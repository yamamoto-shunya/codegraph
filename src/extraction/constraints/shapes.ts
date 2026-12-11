/**
 * Whether a file could hold a rule, read from its text alone. Kept apart from the extractors so that
 * the resolution side (which decides what a sync must re-synthesize) can ask without loading a grammar.
 */

import type { Language } from '../../types';

/** A larger file is left unread for rules: its second parse would be the dearest line of the index. */
export const MAX_CONSTRAINT_PARSE_BYTES = 512 * 1024;

export const TS_FAMILY: ReadonlySet<Language> = new Set(['typescript', 'tsx', 'javascript', 'jsx']);

const TS_SHAPES = [
  /\b(?:minLength|maxLength)\s*:|\bregister\s*\(\s*['"]|\baddMethod\s*\(/,
  /\b[Yy]up\s*\.\s*(?:string|number|mixed|object|array|boolean|date)\b/,
  /\bz(?:od)?\s*\.\s*(?:string|number|enum|coerce|bigint)\b/,
  /\b(?:minLength|maxLength|pattern|required)\b\s*=/,
  /\btype\s+\w+\s*=\s*\|?\s*['"]|:\s*['"][^'"\n]*['"]\s*\|/,
  /\.length\s*(?:[<>]=?|[!=]==?)|[<>]=?\s*\d|[!=]==?\s*(?:null|undefined)\b|\.test\s*\(|\bvalidate[A-Z0-9_]\w*\s*\(|\.(?:safeParse|parse)\s*\(/,
];

const KOTLIN_SHAPES = [
  /@(?:\w+:)?(?:Size|Min|Max|Pattern|NotBlank|NotNull|NotEmpty|Length|Range|Email|DecimalM(?:in|ax)|Positive(?:OrZero)?)\b/,
  /\b(?:require|check)(?:NotNull)?\s*\(/,
  /\belse\s*->\s*throw\b/,
  /\bSQLDataType\b|\bEnumType\b|\bcreateUniqueKey\b|\bconstraint\s*\([^)]*\)\s*\.check\b/,
  /\bvalidate\s*\(\s*[\w.]*::\w+\s*\)/,
];

/** Lines this long on average are a bundle, not code a person wrote; its names (`l`, `u`) say nothing about a field. */
const MINIFIED_MEAN_LINE_CHARS = 300;

function isMinified(source: string): boolean {
  if (source.length < MINIFIED_MEAN_LINE_CHARS) return false;
  let lines = 1;
  for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) lines++;
  return source.length / lines > MINIFIED_MEAN_LINE_CHARS;
}

/** Whether a file of this language could hold a rule: a text read, never a parse. */
export function mayHoldConstraints(language: Language, source: string): boolean {
  if (source.length > MAX_CONSTRAINT_PARSE_BYTES) return false;
  if (isMinified(source)) return false;
  if (TS_FAMILY.has(language)) return TS_SHAPES.some((re) => re.test(source));
  if (language === 'kotlin') return KOTLIN_SHAPES.some((re) => re.test(source));
  return false;
}

const PATH_LANGUAGE: ReadonlyArray<[RegExp, Language]> = [
  [/\.(?:[cm]?[jt]s|[jt]sx)$/i, 'typescript'],
  [/\.kts?$/i, 'kotlin'],
];

/** {@link mayHoldConstraints} for a caller that has a path, not a language; every `.sql` file is a candidate. */
export function mayHoldConstraintsAt(filePath: string, source: string): boolean {
  if (/\.(?:sql|graphqls?|gql)$/i.test(filePath)) return true;
  const hit = PATH_LANGUAGE.find(([re]) => re.test(filePath));
  return hit ? mayHoldConstraints(hit[1], source) : false;
}
