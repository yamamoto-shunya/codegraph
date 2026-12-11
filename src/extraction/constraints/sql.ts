/**
 * MySQL DDL, read as written: `CREATE TABLE` columns and `CHECK`s, and the
 * `ALTER TABLE` statements that change them later.
 *
 * There is no SQL grammar to parse with, so this reads statements the way a
 * migration file states them, in one forward pass: comments blanked (offsets
 * kept, so a line number stays true), statements split at `;` outside quotes
 * and parentheses, and each one matched against the few DDL shapes that state
 * a bound. Every column definition becomes a constraint node, bounded or not,
 * because a later `MODIFY COLUMN` that drops a bound has to be able to
 * supersede an earlier one that set it; the fold across statements, and across
 * files in migration order, is done where all of them are known
 * (graph/constraint-report.ts), not here.
 */

import type { ConstraintBounds, ConstraintMetadata, ConstraintRuleKind, ExtractionResult, Node } from '../../types';
import { generateNodeId } from '../tree-sitter-helpers';
import { attachConstraints, normalizeFieldToken, oneLine, type RawConstraint } from './shared';

interface Span {
  start: number;
  end: number;
}

/** Comments replaced by spaces, newlines kept: an offset in the result is an offset in the source. */
export function blankSqlComments(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === '-' && next === '-' && (i + 2 >= n || /\s/.test(source[i + 2]!))) {
      while (i < n && source[i] !== '\n') { out.push(' '); i++; }
    } else if (c === '#') {
      while (i < n && source[i] !== '\n') { out.push(' '); i++; }
    } else if (c === '/' && next === '*') {
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) { out.push(source[i] === '\n' ? '\n' : ' '); i++; }
      if (i < n) { out.push('  '); i += 2; }
    } else if (c === "'" || c === '"' || c === '`') {
      out.push(c);
      i++;
      while (i < n) {
        const d = source[i]!;
        out.push(d);
        i++;
        if (d === '\\' && c !== '`' && i < n) { out.push(source[i]!); i++; continue; }
        if (d === c) {
          if (source[i] === c) { out.push(c); i++; continue; }
          break;
        }
      }
    } else {
      out.push(c);
      i++;
    }
  }
  return out.join('');
}

/** Split `text[start, end)` at `sep` outside quotes and parentheses. */
function splitTopLevel(text: string, start: number, end: number, sep: string): Span[] {
  const spans: Span[] = [];
  let depth = 0;
  let quote = '';
  let from = start;
  for (let i = start; i < end; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\' && quote !== '`') i++;
      else if (c === quote) quote = '';
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === sep && depth === 0) {
      spans.push({ start: from, end: i });
      from = i + 1;
    }
  }
  spans.push({ start: from, end });
  return spans;
}

/** The offset of the `)` matching the `(` at `open`, or -1. */
function matchingParen(text: string, open: number): number {
  let depth = 0;
  let quote = '';
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\' && quote !== '`') i++;
      else if (c === quote) quote = '';
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

const IDENT = '(?:`[^`]+`|"[^"]+"|\\w+)';
const unquote = (id: string): string => id.replace(/^[`"]|[`"]$/g, '');
const lastIdent = (qualified: string): string => unquote(qualified.split('.').pop() ?? qualified);

const TABLE_LEVEL_START = /^(?:constraint|primary\s+key|unique|key|index|foreign\s+key|fulltext|spatial|check)\b/i;

function lineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function lineAt(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

const withoutStrings = (text: string): string => text.replace(/'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.)*"/g, "''");

/** The bounds a `CHECK` expression states, by column. A comparison states the VALID region, so `<= 40` is a maximum. */
export function parseCheckExpression(expression: string): Map<string, ConstraintBounds> {
  const out = new Map<string, ConstraintBounds>();
  const at = (column: string): ConstraintBounds => {
    const key = unquote(column);
    let b = out.get(key);
    if (!b) out.set(key, (b = {}));
    return b;
  };
  const bound = (value: string, op: string): { min?: number; max?: number } => {
    const v = Number(value);
    const whole = Number.isInteger(v);
    if (op === '<=') return { max: v };
    if (op === '<') return { max: whole ? v - 1 : v };
    if (op === '>=') return { min: v };
    if (op === '>') return { min: whole ? v + 1 : v };
    return { min: v, max: v };
  };
  let rest = expression;
  const consume = (re: RegExp, each: (m: RegExpExecArray) => void): void => {
    rest = rest.replace(re, (...args) => {
      const m = args.slice(0, -2) as unknown as RegExpExecArray;
      each(m);
      return ' '.repeat((args[0] as string).length);
    });
  };
  consume(new RegExp(`(?:char_length|character_length|length)\\s*\\(\\s*(${IDENT})\\s*\\)\\s*(<=|>=|<|>|=)\\s*(\\d+)`, 'gi'), (m) => {
    const b = bound(m[3]!, m[2]!);
    const t = at(m[1]!);
    if (b.min !== undefined) t.minLength = b.min;
    if (b.max !== undefined) t.maxLength = b.max;
  });
  consume(new RegExp(`(${IDENT})\\s+between\\s+(-?\\d+(?:\\.\\d+)?)\\s+and\\s+(-?\\d+(?:\\.\\d+)?)`, 'gi'), (m) => {
    const t = at(m[1]!);
    t.min = Number(m[2]);
    t.max = Number(m[3]);
  });
  consume(new RegExp(`(${IDENT})\\s+in\\s*\\(([^)]*)\\)`, 'gi'), (m) => {
    const values = [...m[2]!.matchAll(/'((?:[^'\\]|\\.|'')*)'|(-?\d+(?:\.\d+)?)/g)].map((v) => v[1] ?? v[2]!);
    if (values.length > 0) at(m[1]!).allowedValues = values;
  });
  consume(new RegExp(`(${IDENT})\\s+(?:regexp|rlike)\\s+'((?:[^'\\\\]|\\\\.|'')*)'`, 'gi'), (m) => {
    at(m[1]!).pattern = m[2]!;
  });
  consume(new RegExp(`(${IDENT})\\s*(<=|>=|<|>)\\s*(-?\\d+(?:\\.\\d+)?)`, 'gi'), (m) => {
    const b = bound(m[3]!, m[2]!);
    const t = at(m[1]!);
    if (b.min !== undefined) t.min = b.min;
    if (b.max !== undefined) t.max = b.max;
  });
  return out;
}

function ruleKindOf(b: ConstraintBounds): ConstraintRuleKind {
  if (b.enumValues || b.allowedValues) return 'enum';
  if (b.minLength !== undefined || b.maxLength !== undefined) return 'length';
  if (b.min !== undefined || b.max !== undefined) return 'range';
  if (b.pattern !== undefined) return 'pattern';
  if (b.nullable === false) return 'nullable';
  return 'schema';
}

interface ColumnDef {
  name: string;
  sqlType: string;
  bounds: ConstraintBounds;
  /** `PRIMARY KEY` or `UNIQUE` written on the column itself. */
  inlineKey?: 'primary_key' | 'unique';
}

/** The columns of a key's parenthesized list, in order: `(`a`, b(10) DESC)` gives `a`, `b`. */
function keyColumnList(list: string): string[] {
  const out: string[] = [];
  for (const part of splitTopLevel(list, 0, list.length, ',')) {
    const m = new RegExp(`^\\s*(${IDENT})`).exec(list.slice(part.start, part.end));
    if (m) out.push(unquote(m[1]!));
  }
  return out;
}

interface KeyDef {
  kind: 'primary_key' | 'unique';
  name?: string;
  columns: string[];
}

const KEY_USING = '(?:\\s+using\\s+\\w+)?';

/** A table-level key as `CREATE TABLE` or `ALTER TABLE ... ADD` writes it, from `text[start, end)`, the `ADD` already removed. */
function parseKeyDef(text: string, start: number, end: number): KeyDef | null {
  const spec = text.slice(start, end);
  const named = new RegExp(`^(?:constraint(?:\\s+(?!primary\\b|unique\\b)(${IDENT}))?\\s+)?`, 'i').exec(spec)!;
  const constraintName = named[1] ? unquote(named[1]) : undefined;
  const rest = spec.slice(named[0].length);
  const listAt = (matched: RegExpExecArray): string[] => {
    const open = start + named[0].length + matched[0].length - 1;
    const close = matchingParen(text, open);
    return close > open ? keyColumnList(text.slice(open + 1, close)) : [];
  };
  const primary = new RegExp(`^primary\\s+key${KEY_USING}\\s*\\(`, 'i').exec(rest);
  if (primary) return { kind: 'primary_key', name: 'PRIMARY', columns: listAt(primary) };
  const unique = new RegExp(`^unique(?:\\s+(?:key|index))?(?:\\s+(?!using\\b)(${IDENT}))?${KEY_USING}\\s*\\(`, 'i').exec(rest);
  if (unique) {
    const columns = listAt(unique);
    return { kind: 'unique', name: unique[1] ? unquote(unique[1]) : constraintName ?? columns[0], columns };
  }
  return null;
}

/** One column definition: `invoice_code VARCHAR(40) NOT NULL CHECK (...)`. Null when it is not one. */
function parseColumnDef(def: string): ColumnDef | null {
  const head = new RegExp(`^\\s*(${IDENT})\\s+([A-Za-z_]\\w*)`).exec(def);
  if (!head) return null;
  const name = unquote(head[1]!);
  const typeName = head[2]!.toLowerCase();
  let cursor = head[0].length;
  let args = '';
  const after = /^\s*\(/.exec(def.slice(cursor));
  if (after) {
    const open = cursor + after[0].length - 1;
    const close = matchingParen(def, open);
    if (close > open) {
      args = def.slice(open + 1, close);
      cursor = close + 1;
    }
  }
  const rest = def.slice(cursor);
  const flat = withoutStrings(rest);
  const bounds: ConstraintBounds = {};
  if (/^(?:var)?(?:char|binary)$|^n(?:var)?char$/.test(typeName)) {
    const n = Number(args.trim());
    if (Number.isInteger(n) && n >= 0) bounds.maxLength = n;
  } else if (typeName === 'enum') {
    bounds.enumValues = [...args.matchAll(/'((?:[^'\\]|\\.|'')*)'/g)].map((m) => m[1]!.replace(/''/g, "'"));
  }
  if (/\bnot\s+null\b/i.test(flat)) bounds.nullable = false;
  const check = /\bcheck\s*\(/i.exec(flat);
  if (check) {
    const open = rest.indexOf('(', check.index);
    const close = matchingParen(rest, open);
    if (close > open) {
      const own = parseCheckExpression(rest.slice(open + 1, close)).get(name);
      if (own) Object.assign(bounds, own);
    }
  }
  const unsigned = /\bunsigned\b/i.test(flat) ? ' UNSIGNED' : '';
  const inlineKey = /\bprimary\s+key\b/i.test(flat) ? 'primary_key' : /\bunique\b/i.test(flat) ? 'unique' : undefined;
  return { name, sqlType: `${typeName.toUpperCase()}${args ? `(${args.replace(/\s+/g, ' ').trim()})` : ''}${unsigned}`, bounds, ...(inlineKey ? { inlineKey } : {}) };
}

export function extractSqlConstraints(filePath: string, source: string): ExtractionResult {
  const started = Date.now();
  const result: ExtractionResult = { nodes: [], edges: [], unresolvedReferences: [], errors: [], durationMs: 0 };
  const lines = source.split('\n');
  const fileNode: Node = {
    id: generateNodeId(filePath, 'file', filePath, 1),
    kind: 'file',
    name: filePath.split('/').pop() || filePath,
    qualifiedName: filePath,
    filePath,
    language: 'sql',
    startLine: 1,
    endLine: lines.length,
    startColumn: 0,
    endColumn: lines[lines.length - 1]?.length ?? 0,
    updatedAt: Date.now(),
  };
  result.nodes.push(fileNode);

  const text = blankSqlComments(source);
  const starts = lineStarts(text);
  const raws: RawConstraint[] = [];

  // A column is not made a symbol: a `field` named `id` for every table that has one put 613 candidates
  // before a Kotlin call to `id()`, past the resolver's ambiguity ceiling, and the call was left unresolved.
  // The rule carries the column's name and normalized identity, which is all a cross-layer join reads.
  const addColumn = (table: string, def: ColumnDef, statement: string, start: number, end: number, renamedFrom?: string): void => {
    const line = lineAt(starts, start);
    const endLine = lineAt(starts, Math.max(start, end - 1));
    const meta: ConstraintMetadata = {
      tier: 'db',
      ruleKind: ruleKindOf(def.bounds),
      targetSymbol: def.name,
      normalizedTarget: normalizeFieldToken(def.name),
      expression: oneLine(text.slice(start, end)),
      normalized: def.bounds,
      origin: 'ddl',
      owner: table,
      statement,
      sqlType: def.sqlType,
      ...(renamedFrom ? { renamedFrom } : {}),
    };
    raws.push({ meta, line, endLine, column: 0 });
  };

  const addCheck = (table: string, statement: string, start: number, end: number, expression: string): void => {
    const line = lineAt(starts, start);
    const endLine = lineAt(starts, Math.max(start, end - 1));
    for (const [column, bounds] of parseCheckExpression(expression)) {
      if (Object.keys(bounds).length === 0) continue;
      const meta: ConstraintMetadata = {
        tier: 'db',
        ruleKind: ruleKindOf(bounds),
        targetSymbol: column,
        normalizedTarget: normalizeFieldToken(column),
        expression: oneLine(`CHECK (${expression})`),
        normalized: bounds,
        origin: 'ddl',
        owner: table,
        statement,
      };
      raws.push({ meta, line, endLine, column: 0 });
    }
  };

  // A table that is dropped or renamed ends the columns an earlier statement gave it: the fold in
  // graph/constraint-tiers.ts reads these markers, which carry no bound of their own.
  const addTableMarker = (table: string, statement: string, start: number, end: number, renamedFrom?: string): void => {
    const meta: ConstraintMetadata = {
      tier: 'db',
      ruleKind: 'schema',
      targetSymbol: '*',
      normalizedTarget: '*',
      expression: oneLine(text.slice(start, end)),
      normalized: {},
      origin: 'ddl',
      owner: table,
      statement,
      ...(renamedFrom ? { renamedFrom } : {}),
    };
    raws.push({ meta, line: lineAt(starts, start), endLine: lineAt(starts, Math.max(start, end - 1)), column: 0 });
  };

  const addKey = (table: string, statement: string, key: KeyDef, start: number, end: number): void => {
    if (key.columns.length === 0) return;
    const meta: ConstraintMetadata = {
      tier: 'db',
      ruleKind: key.kind,
      targetSymbol: key.columns.join(','),
      normalizedTarget: key.columns.map(normalizeFieldToken).join(','),
      expression: oneLine(text.slice(start, end)),
      normalized: {},
      origin: 'ddl',
      owner: table,
      statement,
      keyColumns: key.columns,
      ...(key.name ? { keyName: key.name } : {}),
    };
    raws.push({ meta, line: lineAt(starts, start), endLine: lineAt(starts, Math.max(start, end - 1)), column: 0 });
  };

  const addInlineKey = (table: string, statement: string, column: ColumnDef, start: number, end: number): void =>
    addKey(table, statement, { kind: column.inlineKey!, name: column.inlineKey === 'primary_key' ? 'PRIMARY' : column.name, columns: [column.name] }, start, end);

  const addKeyDrop = (table: string, statement: string, name: string, start: number, end: number): void => {
    const meta: ConstraintMetadata = {
      tier: 'db',
      ruleKind: 'schema',
      targetSymbol: `key:${name}`,
      normalizedTarget: '*',
      expression: oneLine(text.slice(start, end)),
      normalized: {},
      origin: 'ddl',
      owner: table,
      statement,
      keyName: name,
    };
    raws.push({ meta, line: lineAt(starts, start), endLine: lineAt(starts, Math.max(start, end - 1)), column: 0 });
  };

  const columnLike = (spec: string): boolean => !TABLE_LEVEL_START.test(spec.trim());

  for (const statement of splitTopLevel(text, 0, text.length, ';')) {
    const raw = text.slice(statement.start, statement.end);
    const lead = raw.length - raw.trimStart().length;
    const base = statement.start + lead;
    const body = raw.trim();
    if (body.length === 0) continue;

    const create = new RegExp(`^create\\s+(?:temporary\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?((?:${IDENT}\\.)?${IDENT})\\s*\\(`, 'i').exec(body);
    if (create) {
      const table = lastIdent(create[1]!);
      const open = base + create[0].length - 1;
      const close = matchingParen(text, open);
      if (close < 0) continue;
      for (const span of splitTopLevel(text, open + 1, close, ',')) {
        const def = text.slice(span.start, span.end);
        const trimmedLead = def.length - def.trimStart().length;
        const start = span.start + trimmedLead;
        const end = span.end - (def.length - def.trimEnd().length);
        if (end <= start) continue;
        const spec = text.slice(start, end);
        if (columnLike(spec)) {
          const column = parseColumnDef(spec);
          if (column) {
            addColumn(table, column, 'CREATE TABLE', start, end);
            if (column.inlineKey) addInlineKey(table, 'CREATE TABLE KEY', column, start, end);
          }
        } else {
          const key = parseKeyDef(text, start, end);
          if (key) addKey(table, 'CREATE TABLE KEY', key, start, end);
          const check = /^(?:constraint\s+\S+\s+)?check\s*\(/i.exec(spec);
          if (check) {
            const o = start + check[0].length - 1;
            const c = matchingParen(text, o);
            if (c > o) addCheck(table, 'CREATE TABLE CHECK', start, end, text.slice(o + 1, c));
          }
        }
      }
      continue;
    }

    const tableName = `((?:${IDENT}\\.)?${IDENT})`;
    const drop = new RegExp(`^drop\\s+(?:temporary\\s+)?table\\s+(?:if\\s+exists\\s+)?(.*)$`, 'is').exec(body);
    if (drop) {
      for (const name of drop[1]!.replace(/\s+(?:restrict|cascade)\s*$/i, '').split(',')) {
        const t = name.trim();
        if (t) addTableMarker(lastIdent(t), 'DROP TABLE', base, statement.end);
      }
      continue;
    }
    const rename = new RegExp(`^rename\\s+table\\s+(.*)$`, 'is').exec(body);
    if (rename) {
      for (const pair of rename[1]!.split(',')) {
        const pm = new RegExp(`^\\s*${tableName}\\s+to\\s+${tableName}\\s*$`, 'i').exec(pair);
        if (pm) addTableMarker(lastIdent(pm[2]!), 'RENAME TABLE', base, statement.end, lastIdent(pm[1]!));
      }
      continue;
    }

    const uniqueIndex = new RegExp(`^create\\s+unique\\s+index\\s+(${IDENT})${KEY_USING}\\s+on\\s+${tableName}\\s*\\(`, 'i').exec(body);
    if (uniqueIndex) {
      const open = base + uniqueIndex[0].length - 1;
      const close = matchingParen(text, open);
      if (close > open) {
        addKey(lastIdent(uniqueIndex[2]!), 'CREATE INDEX', { kind: 'unique', name: unquote(uniqueIndex[1]!), columns: keyColumnList(text.slice(open + 1, close)) }, base, statement.end);
      }
      continue;
    }
    const dropIndex = new RegExp(`^drop\\s+index\\s+(${IDENT})\\s+on\\s+${tableName}`, 'i').exec(body);
    if (dropIndex) {
      addKeyDrop(lastIdent(dropIndex[2]!), 'DROP INDEX', unquote(dropIndex[1]!), base, statement.end);
      continue;
    }

    const alter = new RegExp(`^alter\\s+table\\s+(?:if\\s+exists\\s+)?((?:${IDENT}\\.)?${IDENT})\\s+`, 'i').exec(body);
    if (!alter) continue;
    const table = lastIdent(alter[1]!);
    const specsFrom = base + alter[0].length;
    for (const span of splitTopLevel(text, specsFrom, statement.end, ',')) {
      const lead2 = text.slice(span.start, span.end).length - text.slice(span.start, span.end).trimStart().length;
      const start = span.start + lead2;
      const end = span.end - (text.slice(span.start, span.end).length - text.slice(span.start, span.end).trimEnd().length);
      if (end <= start) continue;
      const spec = text.slice(start, end);

      const addKeyPrefix = /^add\s+/i.exec(spec);
      const keyDef = addKeyPrefix ? parseKeyDef(text, start + addKeyPrefix[0].length, end) : null;
      if (keyDef) {
        addKey(table, 'ALTER TABLE ADD KEY', keyDef, start, end);
        continue;
      }
      if (/^drop\s+primary\s+key\b/i.test(spec)) {
        addKeyDrop(table, 'ALTER TABLE DROP KEY', 'PRIMARY', start, end);
        continue;
      }
      const dropKey = new RegExp(`^drop\\s+(?:index|key|constraint)\\s+(${IDENT})\\s*$`, 'i').exec(spec);
      if (dropKey) {
        addKeyDrop(table, 'ALTER TABLE DROP KEY', unquote(dropKey[1]!), start, end);
        continue;
      }

      let m = /^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?(.*)$/is.exec(spec);
      const checkAdd = /^add\s+(?:constraint\s+(?:\w+|`[^`]+`)\s+)?check\s*\(/i.exec(spec);
      if (checkAdd) {
        const o = start + checkAdd[0].length - 1;
        const c = matchingParen(text, o);
        if (c > o) addCheck(table, 'ALTER TABLE ADD CHECK', start, end, text.slice(o + 1, c));
        continue;
      }
      if (m && columnLike(m[1]!)) {
        const column = parseColumnDef(m[1]!);
        if (column) {
          addColumn(table, column, 'ALTER TABLE ADD', end - m[1]!.length, end);
          if (column.inlineKey) addInlineKey(table, 'ALTER TABLE ADD KEY', column, end - m[1]!.length, end);
        }
        continue;
      }
      m = /^modify\s+(?:column\s+)?(?:if\s+exists\s+)?(.*)$/is.exec(spec);
      if (m) {
        const column = parseColumnDef(m[1]!);
        if (column) addColumn(table, column, 'ALTER TABLE MODIFY', end - m[1]!.length, end);
        continue;
      }
      m = new RegExp(`^change\\s+(?:column\\s+)?(?:if\\s+exists\\s+)?(${IDENT})\\s+(.*)$`, 'is').exec(spec);
      if (m) {
        const column = parseColumnDef(m[2]!);
        if (column) addColumn(table, column, 'ALTER TABLE CHANGE', end - m[2]!.length, end, unquote(m[1]!));
        continue;
      }
      m = new RegExp(`^rename\\s+(?:to|as)\\s+${tableName}\\s*$`, 'i').exec(spec);
      if (m) {
        addTableMarker(lastIdent(m[1]!), 'RENAME TABLE', start, end, table);
        continue;
      }
      m = new RegExp(`^rename\\s+column\\s+(${IDENT})\\s+to\\s+(${IDENT})`, 'i').exec(spec);
      if (m) {
        const to = unquote(m[2]!);
        addColumn(table, { name: to, sqlType: '', bounds: {} }, 'ALTER TABLE RENAME COLUMN', start, end, unquote(m[1]!));
        continue;
      }
      m = new RegExp(`^drop\\s+column\\s+(?:if\\s+exists\\s+)?(${IDENT})`, 'i').exec(spec);
      if (m) addColumn(table, { name: unquote(m[1]!), sqlType: '', bounds: {} }, 'ALTER TABLE DROP COLUMN', start, end);
    }
  }

  attachConstraints(result, filePath, 'sql', source, raws);
  result.durationMs = Date.now() - started;
  return result;
}
