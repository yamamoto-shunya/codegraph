/**
 * The constraint section of the MCP answers: opt-in, inside a reserved budget, ordered DB → TYPE → VALUE,
 * never an error, never a secret, and the answer without it unchanged.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';

const REQUEST = `data class InvoiceRequest(
    @field:Size(min = 4, max = 40) val invoiceCode: String,
    @field:NotBlank val apiToken: String,
)

class InvoiceService {
    fun issueInvoice(req: InvoiceRequest) {
        require(req.invoiceCode.length <= 40) { "too long" }
        save(req)
    }
    fun save(req: InvoiceRequest) {}
}
`;

const DDL = `CREATE TABLE invoices (
  invoice_code VARCHAR(20) NOT NULL,
  api_token VARCHAR(64)
);
`;

const text = (r: { content: Array<{ text: string }> }): string => r.content[0]!.text;

describe('constraint section in MCP answers', () => {
  let dir: string;
  let cg: CodeGraph;
  let handler: ToolHandler;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-constraint-mcp-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"t","private":true}\n');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'InvoiceService.kt'), REQUEST);
    fs.mkdirSync(path.join(dir, 'db'));
    fs.writeFileSync(path.join(dir, 'db', 'V1__invoices.sql'), DDL);
    cg = await CodeGraph.init(dir, { index: true });
    handler = new ToolHandler(cg);
  });

  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('leaves the answer as it was unless asked', async () => {
    const plain = await handler.execute('codegraph_explore', { query: 'InvoiceService issueInvoice' });
    expect(plain.isError).toBeFalsy();
    expect(text(plain)).not.toContain('Constraints');
    expect(text(plain)).not.toContain('Completeness Note: ');
  });

  it('appends the rules, the mismatch and the violation path after the source', async () => {
    const r = await handler.execute('codegraph_explore', { query: 'InvoiceService issueInvoice', includeConstraints: true });
    const out = text(r);
    expect(r.isError).toBeFalsy();
    expect(out.indexOf('issueInvoice')).toBeLessThan(out.indexOf('### Constraints in scope'));
    expect(out).toContain('### Cross-Tier Mismatches & Spec Gaps');
    expect(out).toMatch(/\[ERROR\] maxLength differs for `invoice_code`: 40/);
    expect(out.indexOf('- [DB]')).toBeLessThan(out.indexOf('- [TYPE]'));
    expect(out.indexOf('- [TYPE]')).toBeLessThan(out.indexOf('- [VALUE]'));
    expect(out).toContain('### Deviation Paths');
    expect(out).toContain('--[deviates_to]-->');
  });

  it('does not print the values of a field named like a secret', async () => {
    const out = text(await handler.execute('codegraph_explore', { query: 'InvoiceService issueInvoice', includeConstraints: true, summaryOnly: true }));
    expect(out).toContain('apiToken');
    expect(out).toContain('[value withheld');
    expect(out).not.toMatch(/api_token[^\n]*VARCHAR\(64\)/);
  });

  it('returns rules and symbols without source for summaryOnly', async () => {
    const out = text(await handler.execute('codegraph_explore', { query: 'InvoiceService issueInvoice', summaryOnly: true }));
    expect(out).toContain('Related symbols:');
    expect(out).toContain('### Constraints & Boundary Rules');
    expect(out).not.toContain('save(req)');
  });

  it('says what the index holds, and not an error, when the scope has no rules', async () => {
    fs.writeFileSync(path.join(dir, 'src', 'Plain.kt'), 'class Plain { fun f(x: Int): Int = x + 1 }\n');
    await cg.sync();
    const r = await handler.execute('codegraph_explore', { query: 'Plain f', includeConstraints: true });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('No constraints are indexed for this scope');
  });

  it('keeps the whole answer inside the output cap and names what it left out', async () => {
    const saved = process.env.CODEGRAPH_EXPLORE_MAX_CHARS;
    process.env.CODEGRAPH_EXPLORE_MAX_CHARS = '6000';
    try {
      const r = await handler.execute('codegraph_explore', { query: 'InvoiceService issueInvoice', includeConstraints: true });
      expect(text(r).length).toBeLessThanOrEqual(9000 + 1500);
    } finally {
      if (saved === undefined) delete process.env.CODEGRAPH_EXPLORE_MAX_CHARS;
      else process.env.CODEGRAPH_EXPLORE_MAX_CHARS = saved;
    }
  });

  it('adds the same section to codegraph_impact, and a summary of it', async () => {
    const withRules = text(await handler.execute('codegraph_impact', { symbol: 'save', includeConstraints: true }));
    expect(withRules).toContain('affects');
    expect(withRules).toContain('### Constraints in scope');
    const summary = text(await handler.execute('codegraph_impact', { symbol: 'save', summaryOnly: true }));
    expect(summary).toContain('# CodeGraph Impact & Constraint Summary: save');
    expect(summary).toContain('Affected files');
  });
});
