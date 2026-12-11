import { describe, it, expect, beforeAll } from 'vitest';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { mayHoldConstraints } from '../src/extraction/constraints';
import type { Edge, ExtractionResult, Node } from '../src/types';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

const constraints = (r: ExtractionResult): Node[] => r.nodes.filter((n) => n.kind === 'constraint');
const find = (r: ExtractionResult, origin: string, name: string): Node => {
  const hit = constraints(r).find((n) => n.constraint!.origin === origin && n.name === name);
  if (!hit) throw new Error(`no ${origin} constraint on ${name}: ${constraints(r).map((n) => `${n.constraint!.origin}:${n.name}`).join(', ')}`);
  return hit;
};
const edgesOf = (r: ExtractionResult, kind: Edge['kind']): Edge[] => r.edges.filter((e) => e.kind === kind);
const nameOf = (r: ExtractionResult, id: string): string => r.nodes.find((n) => n.id === id)?.name ?? '?';

const SOURCE = `package app

data class InvoiceRequest(
    @field:NotBlank
    @field:Size(min = 4, max = 40)
    val invoiceCode: String,
    @field:Min(1) @field:Max(99) val quantity: Int,
    @Pattern(regexp = "^[A-Z]+$") val tag: String?,
    val plain: String,
) {
    @Size(max = 10) val memo: String = ""
}

class InvoiceService {
    fun issueInvoice(req: InvoiceRequest) {
        require(req.quantity in 1..99) { "bad quantity" }
        require(req.invoiceCode.length <= 40 && req.invoiceCode.isNotBlank())
        check(req.memo != null)
        val kind = when (req.tag) {
            "a" -> 1
            "b" -> 2
            else -> throw IllegalArgumentException("unknown tag")
        }
        val bucket = when (req.quantity) {
            in 1..5 -> 1
            else -> 0
        }
    }
}

open class Invoices(
    alias: Name,
    path: Table<out Record>?,
    aliased: Table<InvoicesRecord>?,
    where: Condition?
): TableImpl<InvoicesRecord>(
    alias,
    null,
    path,
    aliased,
    DSL.comment(""),
    where,
) {
    constructor(): this(DSL.name("invoices"), null, null, null)
    val INVOICE_CODE = createField(DSL.name("invoice_code"), SQLDataType.VARCHAR(40).nullable(false), this, "")
    val NOTE = createField(DSL.name("note"), SQLDataType.CLOB, this, "")
}
`;

describe('jOOQ table name', () => {
  it('reads the table from the generated no-argument constructor, and gives none rather than a column', () => {
    const generated = `open class Notes(alias: Name, path: Table<out Record>?): TableImpl<NotesRecord>(alias, null, path, DSL.comment("")) {
    constructor(): this(DSL.name("notes"), null)
    val ID: TableField<NotesRecord, Long?> = createField(DSL.name("id"), SQLDataType.BIGINT.nullable(false), this, "")
    val BODY: TableField<NotesRecord, String?> = createField(DSL.name("body"), SQLDataType.VARCHAR(200), this, "")
}
`;
    const owners = constraints(extractFromSource('db/Notes.kt', generated)).map((n) => `${n.constraint!.owner}.${n.name}`);
    expect(owners).toEqual(['notes.id', 'notes.body']);
    const unknown = `open class Odd(alias: Name): TableImpl<OddRecord>(alias, null) {
    val ID: TableField<OddRecord, Long?> = createField(DSL.name("id"), SQLDataType.BIGINT.nullable(false), this, "")
}
`;
    expect(constraints(extractFromSource('db/Odd.kt', unknown)).map((n) => n.constraint!.owner)).toEqual([undefined]);
  });
});

describe('jOOQ enums', () => {
  it('links an enum column to its generated enum class and reads the class literals', () => {
    const table = `open class Rules(alias: Name, path: Table<out Record>?): TableImpl<RulesRecord>(alias, null, path, DSL.comment("")) {
    constructor(): this(DSL.name("rules"), null)
    val MULTIPLIER: TableField<RulesRecord, RulesMultiplier?> = createField(DSL.name("multiplier"), SQLDataType.VARCHAR(2).nullable(false).asEnumDataType(RulesMultiplier::class.java), this, "")
}
`;
    const col = constraints(extractFromSource('db/Rules.kt', table))[0]!;
    expect(col.constraint).toMatchObject({ origin: 'jooq', owner: 'rules', enumType: 'RulesMultiplier', normalized: { maxLength: 2, nullable: false } });
    const enums = `package db.enums
@Suppress("warnings")
enum class RulesMultiplier(@get:JvmName("literal") public val literal: String) : EnumType {
    \`1\`("1"),
    \`-1\`("-1");
    override fun getCatalog(): Catalog? = null
    override fun getLiteral(): String = literal
}
`;
    const en = constraints(extractFromSource('db/enums/RulesMultiplier.kt', enums));
    expect(en).toHaveLength(1);
    expect(en[0]!.constraint).toMatchObject({ origin: 'jooq-enum', tier: 'db', ruleKind: 'enum', owner: 'RulesMultiplier', normalized: { enumValues: ['1', '-1'] } });
  });
});

describe('Kotlin constraints', () => {
  let r: ExtractionResult;
  beforeAll(() => {
    r = extractFromSource('src/main/kotlin/InvoiceRequest.kt', SOURCE);
  });

  it('reads Bean Validation annotations on constructor parameters and properties, one rule per field', () => {
    const code = find(r, 'bean-validation', 'invoiceCode');
    expect(code.constraint).toMatchObject({
      tier: 'type', ruleKind: 'length', owner: 'InvoiceRequest', valueType: 'String', normalizedTarget: 'invoice_code',
      normalized: { minLength: 4, maxLength: 40, required: true, nullable: false },
    });
    expect(code.startLine).toBe(4);
    expect(find(r, 'bean-validation', 'quantity').constraint!.normalized).toEqual({ min: 1, max: 99 });
    expect(find(r, 'bean-validation', 'tag').constraint!.normalized).toEqual({ pattern: '^[A-Z]+$', nullable: true });
    expect(find(r, 'bean-validation', 'memo').constraint!.normalized).toEqual({ maxLength: 10 });
    expect(constraints(r).some((n) => n.name === 'plain')).toBe(false);
  });

  it('reads require / check preconditions with the exception a violation throws', () => {
    const quantity = constraints(r).find((n) => n.constraint!.origin === 'require' && n.name === 'quantity')!;
    expect(quantity.constraint).toMatchObject({ tier: 'value', ruleKind: 'range', normalized: { min: 1, max: 99 }, deviationAction: 'throw IllegalArgumentException("bad quantity")' });
    const code = constraints(r).find((n) => n.constraint!.origin === 'require' && n.name === 'invoiceCode')!;
    expect(code.constraint!.normalized).toEqual({ maxLength: 40, minLength: 1, required: true, nullable: false });
    const memo = find(r, 'check', 'memo');
    expect(memo.constraint!.deviationAction).toBe('throw IllegalStateException');
    const deviates = edgesOf(r, 'deviates_to').find((e) => e.source === quantity.id)!;
    expect(nameOf(r, deviates.target)).toBe('issueInvoice');
  });

  it('reads a when whose else throws, and not one whose else does not', () => {
    const tag = find(r, 'when', 'tag');
    expect(tag.constraint).toMatchObject({ tier: 'value', ruleKind: 'enum', normalized: { allowedValues: ['a', 'b'] }, deviationAction: expect.stringContaining('IllegalArgumentException') });
    expect(constraints(r).some((n) => n.constraint!.origin === 'when' && n.name === 'quantity')).toBe(false);
  });

  it('binds the function that takes a validated class to it', () => {
    expect(edgesOf(r, 'validates').map((e) => `${nameOf(r, e.source)}->${nameOf(r, e.target)}`)).toEqual(['InvoiceRequest->issueInvoice']);
  });

  it('reads jOOQ createField calls as the DB tier', () => {
    const code = find(r, 'jooq', 'invoice_code');
    expect(code.constraint).toMatchObject({ tier: 'db', ruleKind: 'length', normalizedTarget: 'invoice_code', owner: 'invoices', sqlType: 'VARCHAR(40)', normalized: { maxLength: 40, nullable: false } });
    // The rule is held by the class that stands for its table, `Invoices` for `invoices`.
    const holder = edgesOf(r, 'constrains').find((e) => e.source === code.id)!;
    expect(nameOf(r, holder.target)).toBe('Invoices');
    expect(find(r, 'jooq', 'note').constraint!.normalized).toEqual({});
  });

  it('ids every constraint constraint:<hash> and keeps every edge inside the file', () => {
    for (const n of constraints(r)) expect(n.id).toMatch(/^constraint:[0-9a-f]{32}$/);
    const ids = new Set(r.nodes.map((n) => n.id));
    for (const e of r.edges) {
      expect(ids.has(e.source)).toBe(true);
      expect(ids.has(e.target)).toBe(true);
    }
    expect(edgesOf(r, 'constrains').length).toBe(constraints(r).length);
  });

  it('does not read a file that states no rule', () => {
    const plain = 'class A { fun f(x: Int): Int = x + 1 }\n';
    expect(mayHoldConstraints('kotlin', plain)).toBe(false);
    expect(constraints(extractFromSource('A.kt', plain))).toEqual([]);
  });
});

describe('Valiktor', () => {
  const source = `package app

import org.valiktor.functions.hasSize
import org.valiktor.functions.isBetween
import org.valiktor.functions.isNotBlank

data class Segment(val description: String?, val name: String, val rank: Int, val code: String) {
    init {
        validateAndThrowException(this) {
            validate(Segment::description).hasSize(0, DESCRIPTION_MAX_LENGTH)
            validate(Segment::name)
                .isNotBlank()
                .hasSize(min = 1, max = 100)
            validate(Segment::rank).isBetween(1, 9)
            validate(Segment::code).hasSize(max = UNKNOWN_LIMIT)
        }
    }

    companion object {
        const val DESCRIPTION_MAX_LENGTH = 200
    }
}
`;
  let r: ExtractionResult;
  beforeAll(() => {
    r = extractFromSource('src/Segment.kt', source);
  });

  it('reads a chained rule as one rule on the property, with literals and same-file constants resolved', () => {
    expect(find(r, 'valiktor', 'description').constraint).toMatchObject({
      tier: 'value',
      ruleKind: 'length',
      owner: 'Segment',
      normalizedTarget: 'description',
      normalized: { maxLength: 200 },
      deviationAction: 'throw ConstraintViolationException',
    });
    expect(find(r, 'valiktor', 'name').constraint!.normalized).toEqual({ minLength: 1, required: true, nullable: false, maxLength: 100 });
    expect(find(r, 'valiktor', 'rank').constraint!.normalized).toEqual({ min: 1, max: 9 });
  });

  it('drops a rule whose argument is not a literal or a constant of the file', () => {
    expect(constraints(r).some((n) => n.constraint!.origin === 'valiktor' && n.name === 'code')).toBe(false);
  });

  it('keeps the line of the rule', () => {
    expect(find(r, 'valiktor', 'description').startLine).toBe(10);
  });
});

describe('value classes', () => {
  const source = `package app

import org.valiktor.functions.hasSize
import org.valiktor.functions.isNotNull

@JvmInline
value class SegmentNameJa private constructor(val value: String) {
    init {
        validateAndThrowException(this) {
            validate(SegmentNameJa::value).isNotNull().hasSize(min = 1, max = NAME_JA_MAX_LENGTH)
        }
    }

    companion object {
        const val NAME_JA_MAX_LENGTH = 100
    }
}
`;

  it('names a rule on the wrapped value by the class, and marks it', () => {
    const r = extractFromSource('src/SegmentNameJa.kt', source);
    expect(find(r, 'valiktor', 'segmentNameJa').constraint).toMatchObject({
      tier: 'value',
      owner: 'SegmentNameJa',
      normalizedTarget: 'segment_name_ja',
      valueObject: true,
      normalized: { maxLength: 100, minLength: 1, required: true, nullable: false },
    });
  });
});
