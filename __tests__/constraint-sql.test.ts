import { describe, it, expect } from 'vitest';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { parseCheckExpression } from '../src/extraction/constraints/sql';
import { normalizeFieldToken } from '../src/extraction/constraints/shared';
import type { Node } from '../src/types';

const constraints = (nodes: Node[]) => nodes.filter((n) => n.kind === 'constraint');

describe('normalizeFieldToken', () => {
  it('joins camelCase, snake_case and qualified names on one identity', () => {
    for (const token of ['invoices.invoice_code', 'InvoiceRequest.invoiceCode', 'invoiceCode', '`invoice_code`', 'invoice-code', 'InvoiceCode']) {
      expect(normalizeFieldToken(token)).toBe('invoice_code');
    }
    expect(normalizeFieldToken('HTTPCode')).toBe('http_code');
  });
});

describe('MySQL DDL constraints', () => {
  const ddl = `-- migration
CREATE TABLE IF NOT EXISTS \`invoices\` (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  invoice_code VARCHAR(80) NOT NULL, -- a comment; with a semicolon
  status ENUM('draft','sent','paid') NOT NULL DEFAULT 'draft',
  amount INT NOT NULL CHECK (amount >= 0 AND amount <= 1000000),
  note TEXT NULL,
  PRIMARY KEY (id),
  CONSTRAINT chk_code CHECK (CHAR_LENGTH(invoice_code) >= 4)
);

ALTER TABLE invoices MODIFY COLUMN invoice_code VARCHAR(40) NOT NULL;
ALTER TABLE invoices ADD COLUMN memo VARCHAR(10) NULL, DROP COLUMN note;
ALTER TABLE invoices CHANGE amount total_amount INT NOT NULL;
ALTER TABLE invoices ADD CONSTRAINT chk_total CHECK (total_amount BETWEEN 1 AND 99);
`;

  it('reads CREATE and ALTER statements with true line numbers', () => {
    const result = extractFromSource('db/V1__invoices.sql', ddl);
    const byKey = new Map(constraints(result.nodes).map((n) => [`${n.constraint!.statement}|${n.name}`, n]));

    const code = byKey.get('CREATE TABLE|invoice_code')!;
    expect(code.constraint).toMatchObject({ tier: 'db', ruleKind: 'length', normalizedTarget: 'invoice_code', owner: 'invoices', sqlType: 'VARCHAR(80)' });
    expect(code.constraint!.normalized).toEqual({ maxLength: 80, nullable: false });
    expect(code.startLine).toBe(4);

    expect(byKey.get('CREATE TABLE|status')!.constraint!.normalized.enumValues).toEqual(['draft', 'sent', 'paid']);
    expect(byKey.get('CREATE TABLE|amount')!.constraint!.normalized).toMatchObject({ min: 0, max: 1000000, nullable: false });
    expect(byKey.get('CREATE TABLE|note')!.constraint!.ruleKind).toBe('schema');
    expect(byKey.get('CREATE TABLE CHECK|invoice_code')!.constraint!.normalized).toEqual({ minLength: 4 });

    const modify = byKey.get('ALTER TABLE MODIFY|invoice_code')!;
    expect(modify.constraint!.normalized).toEqual({ maxLength: 40, nullable: false });
    expect(modify.startLine).toBe(12);
    expect(byKey.get('ALTER TABLE ADD|memo')!.constraint!.normalized).toEqual({ maxLength: 10 });
    expect(byKey.get('ALTER TABLE DROP COLUMN|note')!.constraint!.ruleKind).toBe('schema');
    expect(byKey.get('ALTER TABLE CHANGE|total_amount')!.constraint!.renamedFrom).toBe('amount');
    expect(byKey.get('ALTER TABLE ADD CHECK|total_amount')!.constraint!.normalized).toEqual({ min: 1, max: 99 });
  });

  it('makes no symbol of a table or a column, and holds every id to constraint:<hash>', () => {
    const result = extractFromSource('db/V1__invoices.sql', ddl);
    for (const n of constraints(result.nodes)) expect(n.id).toMatch(/^constraint:[0-9a-f]{32}$/);
    const ids = new Set(result.nodes.map((n) => n.id));
    for (const e of result.edges) {
      expect(ids.has(e.source)).toBe(true);
      expect(ids.has(e.target)).toBe(true);
    }
    // A `field` per column named `id` pushed a Kotlin call to `id()` past the resolver's ambiguity ceiling, and a
    // `class` per table put SQL files into the answers of questions that never asked for them.
    expect([...new Set(result.nodes.map((n) => n.kind))].sort()).toEqual(['constraint', 'file']);
    const file = result.nodes.find((n) => n.kind === 'file')!;
    for (const rule of constraints(result.nodes)) {
      expect(result.edges).toContainEqual(expect.objectContaining({ source: rule.id, target: file.id, kind: 'constrains' }));
    }
  });

  it('reads primary and unique keys in every form a migration writes them', () => {
    const keys = (sql: string) =>
      constraints(extractFromSource('db/V2__keys.sql', sql).nodes)
        .filter((n) => n.constraint!.ruleKind === 'unique' || n.constraint!.ruleKind === 'primary_key')
        .map((n) => `${n.constraint!.owner}|${n.constraint!.statement}|${n.constraint!.ruleKind}|${n.constraint!.keyName}|${n.constraint!.keyColumns!.join(',')}`);
    expect(
      keys(`CREATE TABLE segments (
  id BIGINT PRIMARY KEY,
  code VARCHAR(20) UNIQUE,
  tenant_uid VARCHAR(255) NOT NULL,
  abbreviation VARCHAR(20) NOT NULL,
  UNIQUE KEY \`tenant_code\` (\`tenant_uid\`, \`abbreviation\`(10)),
  KEY idx_plain (code)
);
ALTER TABLE segments ADD CONSTRAINT UNIQUE KEY tenant_name (tenant_uid, name_en);
ALTER TABLE segments ADD CONSTRAINT uq_ja UNIQUE (name_ja);
ALTER TABLE segments ADD PRIMARY KEY (id, tenant_uid);
CREATE UNIQUE INDEX uq_en ON segments (name_en);
CREATE INDEX not_a_rule ON segments (code);`)
    ).toEqual([
      'segments|CREATE TABLE KEY|primary_key|PRIMARY|id',
      'segments|CREATE TABLE KEY|unique|code|code',
      'segments|CREATE TABLE KEY|unique|tenant_code|tenant_uid,abbreviation',
      'segments|ALTER TABLE ADD KEY|unique|tenant_name|tenant_uid,name_en',
      'segments|ALTER TABLE ADD KEY|unique|uq_ja|name_ja',
      'segments|ALTER TABLE ADD KEY|primary_key|PRIMARY|id,tenant_uid',
      'segments|CREATE INDEX|unique|uq_en|name_en',
    ]);
  });

  it('reads CHECK expressions as the valid region', () => {
    expect(Object.fromEntries(parseCheckExpression('CHAR_LENGTH(code) < 41 AND qty > 0 AND kind IN (\'a\',\'b\') AND tag REGEXP \'^[a-z]+$\''))).toEqual({
      code: { maxLength: 40 },
      qty: { min: 1 },
      kind: { allowedValues: ['a', 'b'] },
      tag: { pattern: '^[a-z]+$' },
    });
  });

  it('survives a statement it cannot read and a file with no DDL', () => {
    expect(constraints(extractFromSource('x.sql', 'CREATE TABLE broken (id INT').nodes)).toEqual([]);
    expect(constraints(extractFromSource('x.sql', 'SELECT 1; INSERT INTO t VALUES (1);').nodes)).toEqual([]);
  });
});
