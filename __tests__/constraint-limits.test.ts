/**
 * Limits a form states by a named constant or by a flag it sets, and the same limits in Kotlin: read as
 * rules, joined across the two languages, and compared. And what the section keeps of a mismatch that
 * the question is not about.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { queryWords } from '../src/graph/constraint-tiers';
import type { ExtractionResult } from '../src/types';

const constraints = (r: ExtractionResult) => r.nodes.filter((n) => n.kind === 'constraint').map((n) => n.constraint!);

const GUARDS = `import { MAX_KEYS } from './constants';

export const validateKeys = (segmentKeys: string[]) => {
  if (segmentKeys.length > MAX_KEYS) return t('form:too_many');
  return undefined;
};

export const validateAll = (values: { rows: string[] }) => ({
  exceedMaxRows: values.rows.length > 19,
  tooLong: values.rows.length >= MAX_KEYS,
});
`;

describe('limits written as constants and flags', () => {
  let a: ExtractionResult;

  beforeAll(async () => {
    await initGrammars();
    await loadAllGrammars();
    a = extractFromSource('src/components/domain/segmentStructure/UpdateForm/hooks/validate.ts', GUARDS);
  });

  it('keeps the name of a constant the file does not define, and what the comparison adds to it', () => {
    const guard = constraints(a).find((c) => c.origin === 'if-guard' && c.targetSymbol === 'segmentKeys')!;
    expect(guard.boundRef).toEqual({ name: 'MAX_KEYS', bound: 'maxLength', offset: 0 });
    expect(guard.normalized).toEqual({});
    expect(guard.owner).toBe('segmentStructure');
    expect(guard.deviationAction).toContain("return t('form:too_many')");
    const flag = constraints(a).find((c) => c.origin === 'comparison-flag' && c.boundRef)!;
    expect(flag.boundRef).toEqual({ name: 'MAX_KEYS', bound: 'maxLength', offset: -1 });
  });

  it('reads a flag a form sets from a literal limit', () => {
    const flag = constraints(a).find((c) => c.origin === 'comparison-flag' && c.targetSymbol === 'rows' && !c.boundRef)!;
    expect(flag.normalized).toEqual({ maxLength: 19 });
    expect(flag.deviationAction).toBe('sets exceedMaxRows');
    expect(flag.owner).toBe('segmentStructure');
  });

  it('names the field of a wrapper list after the wrapper class', () => {
    const k = extractFromSource(
      'src/Keys.kt',
      `package app

data class SegmentKeys private constructor(val values: List<String>) {
    init { validate(this) { validate(SegmentKeys::values).hasSize(0, MAX_SIZE) } }
    companion object { const val MAX_SIZE = 300 }
}
`,
    );
    const rule = constraints(k).find((c) => c.origin === 'valiktor')!;
    expect(rule.targetSymbol).toBe('segmentKeys');
    expect(rule.valueObject).toBe(true);
    expect(rule.normalized).toEqual({ maxLength: 300 });
  });
});

describe('limits compared across the form and the model', () => {
  let dir: string;
  let cg: CodeGraph;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-constraint-limits-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"t","private":true}\n');
    const fe = path.join(dir, 'src', 'components', 'domain', 'segmentStructure');
    fs.mkdirSync(path.join(fe, 'UpdateForm', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(fe, 'constants.ts'), 'export const MAX_KEYS = 300;\n');
    fs.writeFileSync(path.join(fe, 'UpdateForm', 'hooks', 'validate.ts'), `import { MAX_KEYS } from '../../constants';
export const validateKeys = (segmentKeys: string[]) => {
  if (segmentKeys.length > MAX_KEYS) return t('form:too_many');
  return undefined;
};
export const validateAll = (values: { rows: string[] }) => ({ exceedMaxRows: values.rows.length > 19 });
export const validateNote = (invoiceNote: string) => {
  if (invoiceNote.length > 10) return t('form:note');
  return undefined;
};
`);
    const be = path.join(dir, 'model', 'segment');
    fs.mkdirSync(be, { recursive: true });
    fs.writeFileSync(path.join(be, 'SegmentKeys.kt'), `package app

data class SegmentKeys private constructor(val values: List<String>) {
    init { validate(this) { validate(SegmentKeys::values).hasSize(0, MAX_SIZE) } }
    companion object { const val MAX_SIZE = 250 }
}
`);
    fs.writeFileSync(path.join(be, 'SegmentStructureRows.kt'), `package app

data class SegmentStructureRows private constructor(val values: List<String>) {
    init { validate(this) { validate(SegmentStructureRows::values).hasSize(0, MAX_SEGMENTS) } }
    companion object { const val MAX_SEGMENTS = 20 }
}
`);
    fs.writeFileSync(path.join(be, 'Invoice.kt'), `package app

data class Invoice(val invoiceNote: String) {
    init { validate(this) { validate(Invoice::invoiceNote).hasSize(0, 20) } }
}
`);
    cg = await CodeGraph.init(dir, { index: true });
  });

  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const files = (): string[] => ['src/components/domain/segmentStructure/UpdateForm/hooks/validate.ts', 'model/segment/SegmentKeys.kt', 'model/segment/SegmentStructureRows.kt', 'model/segment/Invoice.kt'];

  it('takes the number of an imported constant from the file that defines it', () => {
    const report = cg.getConstraintReport({ scope: 'files', files: files(), maxChars: 6000, mode: 'summary' });
    expect(report.text).toContain('maxLength=300');
    expect(report.text).toMatch(/maxLength differs for `segment_keys`: 250 at .*SegmentKeys\.kt:4\), 300 at .*validate\.ts:3\)/);
  });

  it('compares a flag set from a literal with the model limit it is about', () => {
    const report = cg.getConstraintReport({ scope: 'files', files: files(), maxChars: 6000, mode: 'summary' });
    expect(report.text).toMatch(/maxLength differs for `rows`: 19 at .*validate\.ts:6\), 20 at .*SegmentStructureRows\.kt:4\)/);
  });

  it('leaves out a mismatch the question does not name, and says so', () => {
    const report = cg.getConstraintReport({ scope: 'files', files: files(), maxChars: 6000, terms: queryWords('segment structure rows keys limit') });
    expect(report.text).toContain('maxLength differs');
    expect(report.text).not.toContain('invoice_note');
    expect(report.text).toMatch(/1 cross-tier mismatch .* about fields the question does not name/);
  });

  it('keeps a limit of each tier in a small room instead of filling it with one', () => {
    const report = cg.getConstraintReport({ scope: 'files', files: files(), maxChars: 1100, terms: queryWords('segment structure rows keys limit') });
    expect(report.text).toContain('[VALUE]');
  });
});
