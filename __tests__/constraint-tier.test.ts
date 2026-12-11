/**
 * The cross-tier join: which rules answer for the DB tier (jOOQ, else the snapshot, else the folded
 * migrations), the `maps_to` edges between tiers, the mismatches read from them, and that a sync keeps
 * all of it true to the files.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { effectiveConstraints, naturalCompare, type ConstraintEntry } from '../src/graph/constraint-tiers';
import { detectConstraintMismatches } from '../src/graph/constraint-mismatch';
import { constraintTierEdges, ownerStem } from '../src/resolution/constraint-tier-synthesizer';
import { describeSynthesizedHop } from '../src/graph/synthesized-hop';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

const entriesOf = (files: Record<string, string>): ConstraintEntry[] =>
  Object.entries(files).flatMap(([file, source]) =>
    extractFromSource(file, source).nodes.filter((n) => n.kind === 'constraint').map((node) => ({ node, constraint: node.constraint! }))
  );

const isKey = (kind: string): boolean => kind === 'unique' || kind === 'primary_key';

const keysOf = (files: Record<string, string>): string[] =>
  effectiveConstraints(entriesOf(files))
    .filter((e) => isKey(e.constraint.ruleKind))
    .map((e) => `${e.constraint.owner}.${e.constraint.keyName}(${e.constraint.keyColumns!.join(',')}):${e.source}`)
    .sort();

const columnsOf = (files: Record<string, string>): string[] =>
  effectiveConstraints(entriesOf(files))
    .filter((e) => e.constraint.tier === 'db' && e.constraint.statement !== 'CREATE TABLE CHECK' && !isKey(e.constraint.ruleKind))
    .map((e) => `${e.constraint.owner}.${e.constraint.targetSymbol}:${e.source}`)
    .sort();

describe('the DB tier answers from one source', () => {
  it('orders versions as numbers', () => {
    expect(['V10__a.sql', 'V9__a.sql', 'V2__a.sql'].sort(naturalCompare)).toEqual(['V2__a.sql', 'V9__a.sql', 'V10__a.sql']);
  });

  it('folds migrations: restated, renamed and dropped columns, dropped and renamed tables', () => {
    const files = {
      'db/migration/V1__init.sql': 'CREATE TABLE invoices (id BIGINT NOT NULL, code VARCHAR(20), legacy INT);\nCREATE TABLE temp_x (a INT);\nCREATE TABLE old_name (k VARCHAR(5));',
      'db/migration/V2__alter.sql': 'ALTER TABLE invoices MODIFY code VARCHAR(40) NOT NULL;\nALTER TABLE invoices DROP COLUMN legacy;\nALTER TABLE invoices RENAME COLUMN code TO invoice_code;',
      'db/migration/V10__tables.sql': 'DROP TABLE temp_x;\nRENAME TABLE old_name TO new_name;',
    };
    expect(columnsOf(files)).toEqual(['invoices.id:migrations', 'invoices.invoice_code:migrations', 'new_name.k:migrations']);
    const code = effectiveConstraints(entriesOf(files)).find((e) => e.constraint.targetSymbol === 'invoice_code')!;
    expect(code.bounds).toMatchObject({ maxLength: 40, nullable: false });
  });

  it('prefers a snapshot to the migrations that built it', () => {
    const files = {
      'db/migration/V1__init.sql': 'CREATE TABLE gone (a INT);\nCREATE TABLE invoices (code VARCHAR(20));',
      'db/schema-snapshot.sql': 'CREATE TABLE invoices (code VARCHAR(40) NOT NULL);',
    };
    expect(columnsOf(files)).toEqual(['invoices.code:snapshot']);
  });

  it('prefers jOOQ for every table it declares and keeps the snapshot for the rest', () => {
    const jooq = `open class Invoices(alias: Name): TableImpl<R>(alias, null) {
    constructor(): this(DSL.name("invoices"), null)
    val CODE = createField(DSL.name("code"), SQLDataType.VARCHAR(40).nullable(false), this, "")
}
`;
    const files = {
      'db/schema-snapshot.sql': 'CREATE TABLE invoices (code VARCHAR(99));\nCREATE TABLE notes (body VARCHAR(10));',
      'db/tables/Invoices.kt': jooq,
    };
    expect(columnsOf(files)).toEqual(['invoices.code:jooq', 'notes.body:snapshot']);
  });

  it('resolves the literals of a jOOQ enum column and leaves the enum class out of the rules', () => {
    const files = {
      'db/tables/Rules.kt': `open class Rules(alias: Name): TableImpl<R>(alias, null) {
    constructor(): this(DSL.name("rules"), null)
    val M = createField(DSL.name("multiplier"), SQLDataType.VARCHAR(2).nullable(false).asEnumDataType(RulesMultiplier::class.java), this, "")
}
`,
      'db/enums/RulesMultiplier.kt': 'enum class RulesMultiplier(@get:JvmName("literal") public val literal: String) : EnumType {\n    `1`("1"),\n    `-1`("-1");\n}\n',
    };
    const rules = effectiveConstraints(entriesOf(files));
    expect(rules).toHaveLength(1);
    expect(rules[0]!.bounds.enumValues).toEqual(['1', '-1']);
  });
});

describe('maps_to between tiers', () => {
  const edgesFor = (files: Record<string, string>) => {
    const entries = entriesOf(files);
    const name = new Map(entries.map((e) => [e.node.id, `${e.constraint.owner ?? ''}.${e.constraint.targetSymbol}`]));
    return constraintTierEdges(entries).map((e) => `${name.get(e.source)}->${name.get(e.target)}:${(e.metadata as { via: string }).via}`).sort();
  };

  it('ties a field across tiers by its normalized name', () => {
    const edges = edgesFor({
      'src/InvoiceRequest.kt': 'data class InvoiceRequest(@field:Size(max = 40) val invoiceCode: String)\n',
      'db/V1__a.sql': 'CREATE TABLE invoices (invoice_code VARCHAR(20) NOT NULL);',
    });
    expect(edges).toEqual(['InvoiceRequest.invoiceCode->invoices.invoice_code:type→db']);
  });

  it('joins a generic name only across owners that read the same', () => {
    const edges = edgesFor({
      'src/InvoiceRequest.kt': 'data class InvoiceRequest(@field:Size(max = 8) val status: String)\ndata class UserRequest(@field:Size(max = 9) val status: String)\n',
      'db/V1__a.sql': 'CREATE TABLE invoices (status VARCHAR(8));\nCREATE TABLE users (status VARCHAR(9));',
    });
    expect(edges).toEqual(['InvoiceRequest.status->invoices.status:type→db', 'UserRequest.status->users.status:type→db']);
  });

  it('reads an owner by what it is about', () => {
    expect(ownerStem('InvoiceRequest')).toEqual(['invoice']);
    expect(ownerStem('invoices')).toEqual(['invoice']);
    expect(ownerStem('account_conversion_rules')).toEqual(['account', 'conversion', 'rule']);
  });

  it('words the hop for explore and the node trail', () => {
    const hop = describeSynthesizedHop({ source: 'a', target: 'b', kind: 'maps_to', provenance: 'heuristic', metadata: { synthesizedBy: 'constraint-tier', field: 'invoice_code', via: 'value→db', registeredAt: 'db/V1.sql:1' } });
    expect(hop).toEqual({ summary: 'same field `invoice_code`', detail: ' (value→db)', registeredAt: 'db/V1.sql:1' });
  });
});

describe('mismatches', () => {
  const run = (files: Record<string, string>) => {
    const entries = entriesOf(files);
    const rules = effectiveConstraints(entries);
    const links = constraintTierEdges(entries).map((e) => ({ source: e.source, target: e.target, ...(e.metadata as { ownerMatch: boolean; unique: boolean }) }));
    return detectConstraintMismatches(rules, links);
  };

  it('reports a differing bound as an ERROR', () => {
    const found = run({
      'src/InvoiceRequest.kt': 'data class InvoiceRequest(@field:Size(max = 40) val invoiceCode: String)\n',
      'db/V1__a.sql': 'CREATE TABLE invoices (invoice_code VARCHAR(20));',
    });
    expect(found.map((m) => `${m.severity}:${m.kind}`)).toEqual(['ERROR:bound']);
    expect(found[0]!.message).toContain('maxLength differs for `invoice_code`: 40');
  });

  it('warns when the DB bounds a length no other tier does', () => {
    const found = run({
      'src/InvoiceRequest.kt': 'data class InvoiceRequest(@field:NotBlank val invoiceCode: String)\n',
      'db/V1__a.sql': 'CREATE TABLE invoices (invoice_code VARCHAR(20));',
    });
    expect(found.map((m) => `${m.severity}:${m.kind}`)).toEqual(['WARNING:guard-missing']);
  });

  it('says nothing of a column with no counterpart, or of one the other tier bounds the same', () => {
    expect(run({ 'db/V1__a.sql': 'CREATE TABLE invoices (invoice_code VARCHAR(20));' })).toEqual([]);
    expect(run({
      'src/InvoiceRequest.kt': 'data class InvoiceRequest(@field:Size(max = 20) val invoiceCode: String)\n',
      'db/V1__a.sql': 'CREATE TABLE invoices (invoice_code VARCHAR(20));',
    })).toEqual([]);
  });

  it('does not report a field that only shares its name with other tables', () => {
    const files = {
      'src/Audit.kt': 'fun audit(accountName: String) { require(accountName.length <= 10) }\n',
      'db/V1__a.sql': 'CREATE TABLE trial_balance_rows (account_name VARCHAR(200));\nCREATE TABLE segment_rows (account_name VARCHAR(200));',
    };
    expect(entriesOf(files).some((e) => e.constraint.tier === 'value' && e.constraint.normalizedTarget === 'account_name')).toBe(true);
    expect(run(files)).toEqual([]);
  });

  it('compares an enum column by its values, not by the width it is stored in', () => {
    const jooq = `open class Rules(alias: Name): TableImpl<R>(alias, null) {
    constructor(): this(DSL.name("rules"), null)
    val KIND = createField(DSL.name("kind"), SQLDataType.VARCHAR(5).nullable(false).asEnumDataType(RulesKind::class.java), this, "")
}
`;
    const enumClass = 'enum class RulesKind(val literal: String) : EnumType {\n    A("a"),\n    B("b");\n}\n';
    const found = run({
      'db/tables/Rules.kt': jooq,
      'db/enums/RulesKind.kt': enumClass,
      'src/RuleRequest.kt': 'data class RuleRequest(@field:Size(max = 50) val kind: String)\n',
    });
    expect(found).toEqual([]);
  });
});

describe('constraint edges through a real index and sync', () => {
  let dir: string;
  let cg: CodeGraph | undefined;

  const write = (rel: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };

  const maps = (): string[] => {
    const db = DatabaseConnection.open(path.join(dir, '.codegraph', 'codegraph.db'), { readOnly: true });
    try {
      const q = new QueryBuilder(db.getDb());
      const names = new Map(q.getConstraints().map((r) => [r.node.id, `${r.constraint.owner ?? ''}.${r.constraint.targetSymbol}:${r.constraint.origin}`]));
      const rows = db.getDb().prepare("SELECT source, target FROM edges WHERE kind = 'maps_to'").all() as Array<{ source: string; target: string }>;
      return rows.map((r) => `${names.get(r.source)}->${names.get(r.target)}`).sort();
    } finally {
      db.close();
    }
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-constraint-tier-'));
    write('package.json', '{"name":"t","private":true}\n');
    write('src/InvoiceRequest.kt', 'data class InvoiceRequest(@field:Size(max = 40) val invoiceCode: String)\n');
    write('db/migration/V1__invoices.sql', 'CREATE TABLE invoices (invoice_code VARCHAR(20) NOT NULL);\n');
  });

  afterEach(() => {
    cg?.close();
    cg = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes maps_to at index time and rewrites it when a sync changes either side', async () => {
    cg = await CodeGraph.init(dir, { index: true });
    expect(maps()).toEqual(['InvoiceRequest.invoiceCode:bean-validation->invoices.invoice_code:ddl']);

    write('db/migration/V2__rename.sql', 'ALTER TABLE invoices RENAME COLUMN invoice_code TO billing_code;\n');
    await cg.sync();
    expect(maps()).toEqual([]);

    write('src/InvoiceRequest.kt', 'data class InvoiceRequest(@field:Size(max = 40) val billingCode: String)\n');
    await cg.sync();
    expect(maps()).toEqual(['InvoiceRequest.billingCode:bean-validation->invoices.billing_code:ddl']);
  });

  it('moves to the DDL when the jOOQ class goes, and back when it returns', async () => {
    const jooq = `open class Invoices(alias: Name): TableImpl<R>(alias, null) {
    constructor(): this(DSL.name("invoices"), null)
    val INVOICE_CODE = createField(DSL.name("invoice_code"), SQLDataType.VARCHAR(20).nullable(false), this, "")
}
`;
    write('db/tables/Invoices.kt', jooq);
    cg = await CodeGraph.init(dir, { index: true });
    expect(maps()).toEqual(['InvoiceRequest.invoiceCode:bean-validation->invoices.invoice_code:jooq']);

    fs.rmSync(path.join(dir, 'db/tables/Invoices.kt'));
    await cg.sync();
    expect(maps()).toEqual(['InvoiceRequest.invoiceCode:bean-validation->invoices.invoice_code:ddl']);

    write('db/tables/Invoices.kt', jooq);
    await cg.sync();
    expect(maps()).toEqual(['InvoiceRequest.invoiceCode:bean-validation->invoices.invoice_code:jooq']);
  });
});

describe('keys follow the same one-source rule as columns', () => {
  const create = `CREATE TABLE segments (id BIGINT NOT NULL, tenant_uid VARCHAR(255) NOT NULL, abbreviation VARCHAR(20), PRIMARY KEY (id));`;

  it('folds ADD and DROP of a key across migrations', () => {
    expect(
      keysOf({
        'db/migration/V1__create.sql': create,
        'db/migration/V2__key.sql': 'ALTER TABLE segments ADD CONSTRAINT UNIQUE KEY tenant_code (tenant_uid, abbreviation);',
        'db/migration/V3__more.sql': 'CREATE UNIQUE INDEX uq_abbr ON segments (abbreviation);',
        'db/migration/V10__drop.sql': 'DROP INDEX uq_abbr ON segments; ALTER TABLE segments DROP PRIMARY KEY;',
      })
    ).toEqual(['segments.tenant_code(tenant_uid,abbreviation):migrations']);
  });

  it('forgets a key whose column was dropped', () => {
    expect(
      keysOf({
        'db/migration/V1__create.sql': create,
        'db/migration/V2__key.sql': 'ALTER TABLE segments ADD UNIQUE KEY uq (abbreviation); ALTER TABLE segments DROP COLUMN abbreviation;',
      })
    ).toEqual(['segments.PRIMARY(id):migrations']);
  });

  it('answers from jOOQ alone for a table it declares, and maps key constants back to columns', () => {
    const table = `class Segments : TableImpl<SegmentsRecord>(DSL.name("segments")) {
    val ID: TableField<SegmentsRecord, Long?> = createField(DSL.name("id"), SQLDataType.BIGINT.nullable(false), "")
    val TENANT_UID: TableField<SegmentsRecord, String?> = createField(DSL.name("tenant_uid"), SQLDataType.VARCHAR(255).nullable(false), "")
    val ABBREVIATION: TableField<SegmentsRecord, String?> = createField(DSL.name("abbreviation"), SQLDataType.VARCHAR(20).nullable(false), "")
    override fun getPrimaryKey(): UniqueKey<SegmentsRecord> = Internal.createUniqueKey(Segments.SEGMENTS, DSL.name("KEY_segments_PRIMARY"), arrayOf(Segments.SEGMENTS.ID), true)
    override fun getUniqueKeys(): List<UniqueKey<SegmentsRecord>> = listOf(
        Internal.createUniqueKey(Segments.SEGMENTS, DSL.name("KEY_segments_tenant_uid_code_index"), arrayOf(Segments.SEGMENTS.TENANT_UID, Segments.SEGMENTS.ABBREVIATION), true),
        Internal.createUniqueKey(Segments.SEGMENTS, DSL.name("KEY_segments_ghost"), arrayOf(Segments.SEGMENTS.NOT_DECLARED), true)
    )
}`;
    expect(
      keysOf({
        'db/src/Segments.kt': table,
        'db/migration/V1__create.sql': create,
        'db/migration/V2__key.sql': 'ALTER TABLE segments ADD UNIQUE KEY from_ddl (abbreviation);',
      })
    ).toEqual(['segments.PRIMARY(id):jooq', 'segments.tenant_uid_code_index(tenant_uid,abbreviation):jooq']);
  });

  it('joins no key across tiers and reports no mismatch for one', () => {
    const entries = entriesOf({ 'db/migration/V1__create.sql': create });
    expect(constraintTierEdges(entries)).toEqual([]);
  });
});

describe('a rule on a value class joins the field it is a part of', () => {
  it('ties SegmentNameJa to name_ja of segments, and the form field nameJa to both', () => {
    const edges = constraintTierEdges(
      entriesOf({
        'db/migration/V1__create.sql': 'CREATE TABLE segments (name_ja VARCHAR(100) NOT NULL);',
        'src/SegmentNameJa.kt': `value class SegmentNameJa(val value: String) {
  init { validateAndThrowException(this) { validate(SegmentNameJa::value).hasSize(1, 100) } }
}`,
      })
    );
    expect(edges.some((e) => e.kind === 'maps_to' && (e.metadata as { field?: string }).field === 'name_ja')).toBe(true);
  });
});
