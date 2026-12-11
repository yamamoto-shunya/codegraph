/**
 * Constraints through a real index: written beside their nodes, readable
 * through the view and QueryBuilder.getConstraints, and kept in step with the
 * files by sync — re-read on an edit, gone with the file.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ToolHandler } from '../src/mcp/tools';

const SCHEMA = `export function check(code: string) {
  if (code.length > 64) {
    throw new Error('too long');
  }
}
`;

const DDL = `CREATE TABLE invoices (
  invoice_code VARCHAR(80) NOT NULL
);
`;

const REQUEST = `data class InvoiceRequest(
    @field:Size(min = 4, max = 40) val invoiceCode: String,
)
`;

describe('constraints in a real index', () => {
  let dir: string;
  let cg: CodeGraph | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-constraint-index-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"t","private":true}\n');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'check.ts'), SCHEMA);
    fs.writeFileSync(path.join(dir, 'src', 'InvoiceRequest.kt'), REQUEST);
    fs.mkdirSync(path.join(dir, 'db'));
    fs.writeFileSync(path.join(dir, 'db', 'V1__invoices.sql'), DDL);
  });

  afterEach(() => {
    cg?.close();
    cg = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const read = () => {
    const db = DatabaseConnection.open(path.join(dir, '.codegraph', 'codegraph.db'), { readOnly: true });
    try {
      const rules = new QueryBuilder(db.getDb()).getConstraints();
      const view = db.getDb().prepare('SELECT file_path, tier, normalized_target, deviation_action FROM v_constraints ORDER BY file_path, start_line').all();
      const orphans = db.getDb().prepare('SELECT count(*) AS c FROM constraint_metadata WHERE node_id NOT IN (SELECT id FROM nodes)').get() as { c: number };
      return { rules, view, orphans: orphans.c };
    } finally {
      db.close();
    }
  };

  it('persists rules for the TypeScript, Kotlin and SQL files of a project', async () => {
    cg = await CodeGraph.init(dir, { index: true });
    cg.close();
    cg = undefined;
    const { rules, view, orphans } = read();
    expect(rules.map((r) => `${r.node.filePath}|${r.constraint.tier}|${r.constraint.normalizedTarget}`).sort()).toEqual([
      'db/V1__invoices.sql|db|invoice_code',
      'src/InvoiceRequest.kt|type|invoice_code',
      'src/check.ts|value|code',
    ]);
    expect(rules.find((r) => r.node.filePath === 'src/check.ts')!.constraint.normalized).toEqual({ maxLength: 64 });
    expect(view).toContainEqual({ file_path: 'src/check.ts', tier: 'value', normalized_target: 'code', deviation_action: expect.stringContaining('throw') });
    expect(orphans).toBe(0);
  });

  it('re-reads a rule when its file changes and drops it with the file', async () => {
    cg = await CodeGraph.init(dir, { index: true });
    fs.writeFileSync(path.join(dir, 'src', 'check.ts'), SCHEMA.replace('64', '32'));
    fs.rmSync(path.join(dir, 'src', 'InvoiceRequest.kt'));
    await cg.sync();
    cg.close();
    cg = undefined;

    const { rules, orphans } = read();
    const byFile = new Map(rules.map((r) => [r.node.filePath, r.constraint]));
    expect(byFile.get('src/check.ts')!.normalized).toEqual({ maxLength: 32 });
    expect(byFile.has('src/InvoiceRequest.kt')).toBe(false);
    expect(rules.filter((r) => r.node.filePath === 'src/check.ts')).toHaveLength(1);
    expect(orphans).toBe(0);
  });

  it('removes the rule when an edit leaves the file stating none', async () => {
    cg = await CodeGraph.init(dir, { index: true });
    fs.writeFileSync(path.join(dir, 'src', 'check.ts'), 'export const ok = true;\n');
    await cg.sync();
    cg.close();
    cg = undefined;
    expect(read().rules.some((r) => r.node.filePath === 'src/check.ts')).toBe(false);
  });

  it('keeps rules out of every listing and search of symbols', async () => {
    fs.writeFileSync(path.join(dir, 'src', 'check.ts'), `export function submitInvoice(invoiceCode: string) {
  if (invoiceCode.length > 64) {
    throw new Error('too long');
  }
  return save(invoiceCode);
}
function save(invoiceCode: string) { return invoiceCode; }
`);
    cg = await CodeGraph.init(dir, { index: true });
    expect(read().rules.some((r) => r.node.filePath === 'src/check.ts')).toBe(true);

    expect(cg.searchNodes('invoiceCode').map((r) => r.node.kind)).not.toContain('constraint');
    expect(cg.searchNodes('invoiceCode', { kinds: ['constraint'] }).map((r) => r.node.kind)).toEqual(['constraint', 'constraint']);
    expect(cg.getNodesInFile('src/check.ts').map((n) => n.kind)).not.toContain('constraint');
    expect(cg.getNodesByKind('constraint').length).toBeGreaterThan(0);

    const answer = await new ToolHandler(cg).execute('codegraph_explore', { query: 'submitInvoice save invoiceCode' });
    const text = answer.content[0]!.text;
    expect(text).toContain('submitInvoice');
    expect(text).not.toMatch(/constraint/i);
  });

  it('still counts a .d.ts of string unions as declaration-only', async () => {
    fs.mkdirSync(path.join(dir, 'types'));
    fs.writeFileSync(path.join(dir, 'types', 'shims.d.ts'), "export type Role = 'member' | 'admin';\nexport interface Account { role: Role }\n");
    cg = await CodeGraph.init(dir, { index: true });
    cg.close();
    cg = undefined;
    const db = DatabaseConnection.open(path.join(dir, '.codegraph', 'codegraph.db'), { readOnly: true });
    try {
      const q = new QueryBuilder(db.getDb());
      expect(q.getConstraints().some((r) => r.node.filePath === 'types/shims.d.ts')).toBe(true);
      expect([...q.getAmbientDeclarationPathsAmong(['types/shims.d.ts'])]).toEqual(['types/shims.d.ts']);
    } finally {
      db.close();
    }
  });
});
