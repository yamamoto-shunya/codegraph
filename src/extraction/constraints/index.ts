/**
 * Constraint extraction, run after the ordinary extractor has finished a file:
 * the rules the file states (a bound on a field, what a violation does) become
 * `constraint` nodes with their edges, appended to the file's own result.
 *
 * The file is parsed a second time here, with the grammar the ordinary pass
 * used, so a file pays for this only when {@link mayHoldConstraints} says it
 * could hold a rule (a cheap read of the text, no parse) and is under
 * {@link MAX_CONSTRAINT_PARSE_BYTES}. Both extraction engines reach it through
 * extractFromSource, so the native kernel and the wasm one give the same rules.
 */

import type { ExtractionResult, Language } from '../../types';
import { getParser } from '../grammars';
import { parseWithinBudget } from '../parse-budget';
import { attachConstraints } from './shared';
import { extractKotlinConstraints } from './kotlin';
import { extractTsConstraints } from './typescript';
import { TS_FAMILY, mayHoldConstraints } from './shapes';

export { MAX_CONSTRAINT_PARSE_BYTES, mayHoldConstraints, mayHoldConstraintsAt } from './shapes';

export function appendConstraints(result: ExtractionResult, filePath: string, source: string, language: Language): void {
  if (!mayHoldConstraints(language, source)) return;
  try {
    const parser = getParser(language);
    if (!parser) return;
    const tree = parseWithinBudget(parser, source);
    if (!tree) return;
    try {
      if (TS_FAMILY.has(language)) {
        const { raws, bindings } = extractTsConstraints(tree.rootNode, filePath);
        attachConstraints(result, filePath, language, source, raws, bindings);
      } else if (language === 'kotlin') {
        const { raws, bindings } = extractKotlinConstraints(tree.rootNode, source);
        attachConstraints(result, filePath, language, source, raws, bindings);
      }
    } finally {
      tree.delete();
    }
  } catch (err) {
    result.errors.push({
      message: `Constraint extraction failed: ${err instanceof Error ? err.message : String(err)}`,
      filePath,
      severity: 'warning',
    });
  }
}
