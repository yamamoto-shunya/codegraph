/**
 * TypeScript / TSX / JavaScript constraints, read from the syntax tree:
 *
 *  - value: an `if` whose condition bounds a field and whose body is a way out
 *    (`throw`, an early `return`, a 4xx response), and the `minLength` /
 *    `maxLength` / `pattern` / `required` attributes of a JSX `<input>`;
 *  - type: a Zod chain (`z.string().min(4).max(64)`, `z.enum([...])`), a union
 *    of string literals;
 *  - the schemas and validators a function calls (`Schema.parse(x)`,
 *    `validateInvoice(x)`), as bindings.
 *
 * A comparison inside such an `if` names the INVALID region, so `len > 64` is a
 * maximum of 64. An `if` that is not a way out states nothing about validity
 * and is not read. The call-site conditions `graph/branch-guards.ts` labels
 * are a different thing (where a call runs, computed at query time, nothing
 * stored); this reads what a field must satisfy and keeps it.
 */

import type { Node as SyntaxNode } from 'web-tree-sitter';
import type { ConstraintBounds, ConstraintMetadata, ConstraintRuleKind } from '../../types';
import { normalizeFieldToken, oneLine, ownerStem, type RawBinding, type RawConstraint } from './shared';

export interface TsConstraintOutput {
  raws: RawConstraint[];
  bindings: RawBinding[];
}

/** A validator that answers with its message: `return t('form:too_long')`. */
const TRANSLATE_CALL = /^(?:\w+\.)?t\(/;
const STATUS = /status(?:Code)?\s*[:(=]?\s*([45]\d\d)\b/;
const PASS_THROUGH_METHODS = new Set(['trim', 'toString', 'toLowerCase', 'toUpperCase', 'normalize', 'trimStart', 'trimEnd']);
const PARSE_METHODS = new Set(['parse', 'safeParse', 'parseAsync', 'safeParseAsync']);
const ZOD_ROOTS = new Set(['z', 'zod']);
const YUP_ROOTS = new Set(['yup', 'Yup']);
const YUP_BUILTIN = new Set([
  'string', 'number', 'boolean', 'bool', 'date', 'array', 'object', 'mixed', 'tuple', 'ref', 'lazy', 'required', 'notRequired', 'optional', 'defined',
  'nullable', 'nonNullable', 'min', 'max', 'length', 'matches', 'email', 'url', 'uuid', 'oneOf', 'notOneOf', 'trim', 'lowercase', 'uppercase',
  'default', 'label', 'meta', 'strict', 'transform', 'typeError', 'positive', 'negative', 'integer', 'lessThan', 'moreThan', 'round', 'truncate',
  'of', 'ensure', 'compact', 'shape', 'concat', 'withMutation', 'describe', 'cast', 'isValid', 'validate', 'datetime', 'json', 'noUnknown', 'camelCase',
  'snakeCase', 'constantCase', 'pick', 'omit', 'partial', 'deepPartial', 'from', 'test', 'when', 'oneOfType', 'validateSync', 'isValidSync',
]);

const row = (n: SyntaxNode): number => n.startPosition.row + 1;
const endRow = (n: SyntaxNode): number => n.endPosition.row + 1;

function ruleKindOf(b: ConstraintBounds): ConstraintRuleKind {
  if (b.enumValues || b.allowedValues) return 'enum';
  if (b.minLength !== undefined || b.maxLength !== undefined) return 'length';
  if (b.min !== undefined || b.max !== undefined) return 'range';
  if (b.pattern !== undefined) return 'pattern';
  if (b.nullable !== undefined || b.required !== undefined) return 'nullable';
  return 'schema';
}

const hasBounds = (b: ConstraintBounds): boolean => Object.keys(b).length > 0;

function stripWrappers(n: SyntaxNode): SyntaxNode {
  let cur = n;
  while (cur.type === 'parenthesized_expression' || cur.type === 'non_null_expression' || cur.type === 'as_expression' || cur.type === 'satisfies_expression') {
    const inner = cur.namedChildren[0];
    if (!inner) break;
    cur = inner;
  }
  return cur;
}

/** The field a value expression names: `form.invoiceCode.trim()` → `invoiceCode`. */
function subjectOf(n: SyntaxNode): string | null {
  const e = stripWrappers(n);
  if (e.type === 'identifier') return e.text;
  if (e.type === 'member_expression') return e.childForFieldName('property')?.text ?? null;
  if (e.type === 'subscript_expression') {
    const index = e.childForFieldName('index');
    return index && (index.type === 'string') ? stringValue(index) : null;
  }
  if (e.type === 'call_expression') {
    const fn = e.childForFieldName('function');
    if (fn?.type === 'member_expression' && PASS_THROUGH_METHODS.has(fn.childForFieldName('property')?.text ?? '')) {
      const object = fn.childForFieldName('object');
      return object ? subjectOf(object) : null;
    }
  }
  return null;
}

function stringValue(n: SyntaxNode): string | null {
  if (n.type === 'string') return n.text.slice(1, -1);
  if (n.type === 'template_string' && !n.text.includes('${')) return n.text.slice(1, -1);
  return null;
}

class Consts {
  readonly numbers = new Map<string, number>();
  readonly regexes = new Map<string, string>();

  constructor(root: SyntaxNode) {
    for (const d of root.descendantsOfType('variable_declarator')) {
      const name = d.childForFieldName('name');
      const value = d.childForFieldName('value');
      if (!name || !value || name.type !== 'identifier') continue;
      if (value.type === 'number') this.numbers.set(name.text, Number(value.text.replace(/_/g, '')));
      else if (value.type === 'regex') this.regexes.set(name.text, regexSource(value));
    }
  }

  number(n: SyntaxNode | null | undefined): number | null {
    if (!n) return null;
    const e = stripWrappers(n);
    if (e.type === 'number') {
      const v = Number(e.text.replace(/_/g, ''));
      return Number.isFinite(v) ? v : null;
    }
    if (e.type === 'unary_expression' && e.text.startsWith('-')) {
      const inner = this.number(e.childForFieldName('argument'));
      return inner === null ? null : -inner;
    }
    if (e.type === 'identifier') return this.numbers.get(e.text) ?? null;
    return null;
  }

  regex(n: SyntaxNode | null | undefined): string | null {
    if (!n) return null;
    const e = stripWrappers(n);
    if (e.type === 'regex') return regexSource(e);
    if (e.type === 'identifier') return this.regexes.get(e.text) ?? null;
    return null;
  }
}

function regexSource(n: SyntaxNode): string {
  return n.childForFieldName('pattern')?.text ?? n.text.replace(/^\//, '').replace(/\/[a-z]*$/, '');
}

// -- if guards ---------------------------------------------------------------

/** What a violation does, when the block is a way out of the function; null otherwise. */
function deviationOf(block: SyntaxNode | null): { action: string; line: number } | null {
  if (!block) return null;
  const statements = block.type === 'statement_block' ? block.namedChildren.slice(0, 4) : [block];
  for (const s of statements) {
    if (s.type === 'throw_statement') return { action: oneLine(s.text.replace(/;$/, '')).slice(0, 120), line: row(s) };
    const status = STATUS.exec(s.text);
    if (s.type === 'return_statement') {
      const arg = s.namedChildren[0];
      if (status) return { action: `return HTTP ${status[1]}`, line: row(s) };
      if (!arg) return { action: 'return', line: row(s) };
      // `return undefined` is the way out of a callback that has nothing to say (`if (keys.length > 0) return undefined`), not a refusal.
      if (/^(?:false|null)$/.test(arg.text) || /error/i.test(arg.text) || TRANSLATE_CALL.test(arg.text)) return { action: oneLine(s.text.replace(/;$/, '')).slice(0, 120), line: row(s) };
      continue;
    }
    if (s.type === 'expression_statement' && status) return { action: `HTTP ${status[1]}`, line: row(s) };
    if (s.type === 'expression_statement' && /^set\w*Error\s*\(/.test(s.text)) return { action: oneLine(s.text.replace(/;$/, '')).slice(0, 120), line: row(s) };
  }
  return null;
}

type BoundRef = NonNullable<ConstraintMetadata['boundRef']>;

interface Atom {
  subject: string;
  bounds: ConstraintBounds;
  ref?: BoundRef;
}

/** A whole number no source writes as a bound: the comparison is read against it, and what it adds to it is the offset. */
const REF_SENTINEL = 1_000_003;
const CONSTANT_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^[A-Z][A-Z0-9]{2,}$/;

function constantRefName(n: SyntaxNode): string | null {
  const e = stripWrappers(n);
  return e.type === 'identifier' && CONSTANT_NAME.test(e.text) ? e.text : null;
}

function refBounds(op: string, length: boolean, name: string): { bounds: ConstraintBounds; ref: BoundRef } | null {
  const implied = boundsOfComparison(op, REF_SENTINEL, length);
  const keys = implied ? Object.keys(implied) : [];
  if (!implied || keys.length !== 1) return null;
  const bound = keys[0] as BoundRef['bound'];
  return { bounds: {}, ref: { name, bound, offset: implied[bound]! - REF_SENTINEL } };
}

const FLIP: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '==': '==', '===': '===', '!=': '!=', '!==': '!==' };

/** The invalid-region comparison `subject OP n` as the bounds it implies for a VALID value. */
function boundsOfComparison(op: string, n: number, length: boolean): ConstraintBounds | null {
  const whole = Number.isInteger(n);
  const lo = length ? 'minLength' : 'min';
  const hi = length ? 'maxLength' : 'max';
  switch (op) {
    case '<': return { [lo]: n };
    case '<=': return { [lo]: whole ? n + 1 : n };
    case '>': return { [hi]: n };
    case '>=': return { [hi]: whole ? n - 1 : n };
    case '===':
    case '==': return length && n === 0 ? { minLength: 1 } : null;
    case '!==':
    case '!=': return length ? { minLength: n, maxLength: n } : null;
    default: return null;
  }
}

function isPresenceCheck(n: SyntaxNode): boolean {
  const e = stripWrappers(n);
  if (e.type === 'identifier' || e.type === 'member_expression') return true;
  if (e.type === 'binary_expression') {
    const op = e.childForFieldName('operator')?.text ?? '';
    const right = e.childForFieldName('right')?.text ?? '';
    return (op === '!=' || op === '!==') && (right === 'null' || right === 'undefined');
  }
  return false;
}

function flatten(n: SyntaxNode): SyntaxNode[] {
  const e = stripWrappers(n);
  if (e.type !== 'binary_expression') return [e];
  const op = e.childForFieldName('operator')?.text;
  const left = e.childForFieldName('left');
  const right = e.childForFieldName('right');
  if (!left || !right) return [e];
  if (op === '||' || op === '??') return [...flatten(left), ...flatten(right)];
  if (op === '&&') {
    if (isPresenceCheck(left)) return flatten(right);
    if (isPresenceCheck(right)) return flatten(left);
  }
  return [e];
}

function readAtom(atom: SyntaxNode, consts: Consts): Atom | null {
  const e = atom;
  if (e.type === 'unary_expression' && e.childForFieldName('operator')?.text === '!') {
    const arg = e.childForFieldName('argument');
    if (!arg) return null;
    const inner = stripWrappers(arg);
    if (inner.type === 'call_expression') {
      const fn = inner.childForFieldName('function');
      if (fn?.type === 'member_expression' && fn.childForFieldName('property')?.text === 'test') {
        const pattern = consts.regex(fn.childForFieldName('object'));
        const subject = subjectOf(inner.childForFieldName('arguments')?.namedChildren[0] ?? inner);
        return pattern !== null && subject ? { subject, bounds: { pattern } } : null;
      }
      return null;
    }
    const subject = subjectOf(inner);
    return subject ? { subject, bounds: { required: true, nullable: false } } : null;
  }
  if (e.type !== 'binary_expression') return null;
  let op = e.childForFieldName('operator')?.text ?? '';
  let left = e.childForFieldName('left');
  let right = e.childForFieldName('right');
  if (!left || !right) return null;
  const nullish = (x: SyntaxNode): boolean => x.text === 'null' || x.text === 'undefined';
  if ((op === '==' || op === '===') && (nullish(right) || nullish(left))) {
    const subject = subjectOf(nullish(right) ? left : right);
    return subject ? { subject, bounds: { required: true, nullable: false } } : null;
  }
  if (consts.number(left) !== null && consts.number(right) === null) {
    [left, right] = [right, left];
    op = FLIP[op] ?? op;
  }
  const n = consts.number(right);
  const refName = n === null ? constantRefName(right) : null;
  if (n === null && refName === null) return null;
  const target = stripWrappers(left);
  const isLength = target.type === 'member_expression' && target.childForFieldName('property')?.text === 'length';
  const subject = isLength ? subjectOf(target.childForFieldName('object') ?? target) : subjectOf(target);
  if (!subject) return null;
  if (n === null) {
    const ref = refBounds(op, isLength, refName!);
    return ref ? { subject, ...ref } : null;
  }
  const bounds = boundsOfComparison(op, n, isLength);
  return bounds ? { subject, bounds } : null;
}

function ifGuards(root: SyntaxNode, consts: Consts, out: RawConstraint[], filePath: string): void {
  for (const node of root.descendantsOfType('if_statement')) {
    const condition = node.childForFieldName('condition');
    const consequence = node.childForFieldName('consequence');
    if (!condition || !consequence) continue;
    const deviation = deviationOf(consequence);
    if (!deviation) continue;
    const merged = new Map<string, { bounds: ConstraintBounds; ref?: BoundRef }>();
    for (const atom of flatten(condition)) {
      const read = readAtom(atom, consts);
      if (!read) continue;
      const before = merged.get(read.subject);
      merged.set(read.subject, { bounds: { ...(before?.bounds ?? {}), ...read.bounds }, ref: before?.ref ?? read.ref });
    }
    for (const [subject, { bounds: normalized, ref }] of merged) {
      if (!hasBounds(normalized) && !ref) continue;
      const meta: ConstraintMetadata = {
        tier: 'value',
        ruleKind: ruleKindOf(hasBounds(normalized) ? normalized : { [ref!.bound]: 0 }),
        targetSymbol: subject,
        normalizedTarget: '',
        expression: `if ${oneLine(condition.text)}`,
        normalized,
        origin: 'if-guard',
        ...(ref ? { boundRef: ref, owner: uiOwner(filePath) } : {}),
        deviationAction: deviation.action,
        deviationLine: deviation.line,
      };
      out.push({ meta, line: row(node), endLine: endRow(consequence), column: node.startPosition.column, targetName: subject, deviation });
    }
  }
}

// -- A flag set from a comparison -------------------------------------------

/** `exceedMaxRows: rows.length > 19`, `const tooLong = name.length > MAX_NAME`: the flag a form sets from a limit, which is where a limit is often written. */
const LIMIT_FLAG = /(?:exceed|over(?:flow|limit)?|too(?:many|long|large|big|short)|max|limit)/i;

function comparisonFlags(root: SyntaxNode, consts: Consts, out: RawConstraint[], filePath: string): void {
  const sites: Array<{ name: string; value: SyntaxNode; at: SyntaxNode }> = [];
  for (const pair of root.descendantsOfType('pair')) {
    const key = pair.childForFieldName('key');
    const value = pair.childForFieldName('value');
    if (key && value) sites.push({ name: key.text.replace(/^['"]|['"]$/g, ''), value, at: pair });
  }
  for (const d of root.descendantsOfType('variable_declarator')) {
    const name = d.childForFieldName('name');
    const value = d.childForFieldName('value');
    if (name?.type === 'identifier' && value) sites.push({ name: name.text, value, at: d });
  }
  for (const { name, value, at } of sites) {
    if (!LIMIT_FLAG.test(name) || stripWrappers(value).type !== 'binary_expression') continue;
    const merged = new Map<string, { bounds: ConstraintBounds; ref?: BoundRef }>();
    for (const atom of flatten(value)) {
      const read = readAtom(atom, consts);
      if (!read) continue;
      const before = merged.get(read.subject);
      merged.set(read.subject, { bounds: { ...(before?.bounds ?? {}), ...read.bounds }, ref: before?.ref ?? read.ref });
    }
    for (const [subject, { bounds: normalized, ref }] of merged) {
      if (!hasBounds(normalized) && !ref) continue;
      const action = `sets ${name}`;
      const meta: ConstraintMetadata = {
        tier: 'value',
        ruleKind: ruleKindOf(hasBounds(normalized) ? normalized : { [ref!.bound]: 0 }),
        targetSymbol: subject,
        normalizedTarget: '',
        expression: oneLine(`${name}: ${value.text}`),
        normalized,
        origin: 'comparison-flag',
        owner: uiOwner(filePath),
        ...(ref ? { boundRef: ref } : {}),
        deviationAction: action,
        deviationLine: row(at),
      };
      out.push({ meta, line: row(at), endLine: endRow(at), column: at.startPosition.column, targetName: subject, deviation: { action, line: row(at) } });
    }
  }
}

// -- Zod ---------------------------------------------------------------------

interface ChainCall {
  name: string;
  args: SyntaxNode[];
}

type SchemaLibrary = 'zod' | 'yup';

/** The calls of `z.string().min(4).max(64)` or `yup.string().max(64)`, innermost first, or null when the chain is not rooted at one of them. */
function schemaChain(top: SyntaxNode): { calls: ChainCall[]; library: SchemaLibrary } | null {
  const calls: ChainCall[] = [];
  let cur: SyntaxNode | null = top;
  while (cur && cur.type === 'call_expression') {
    const fn: SyntaxNode | null = cur.childForFieldName('function');
    if (!fn || fn.type !== 'member_expression') return null;
    calls.push({ name: fn.childForFieldName('property')?.text ?? '', args: cur.childForFieldName('arguments')?.namedChildren ?? [] });
    cur = fn.childForFieldName('object');
  }
  if (!cur) return null;
  const rootText = cur.text.replace(/\s+/g, '');
  if (YUP_ROOTS.has(rootText)) return { calls: calls.reverse(), library: 'yup' };
  if (!ZOD_ROOTS.has(rootText) && !ZOD_ROOTS.has(rootText.replace(/\.coerce$/, ''))) return null;
  return { calls: calls.reverse(), library: 'zod' };
}

function isChainTop(n: SyntaxNode): boolean {
  const parent = n.parent;
  return !(parent && parent.type === 'member_expression' && parent.childForFieldName('object')?.id === n.id);
}

function zodBounds(chain: ChainCall[], consts: Consts): ConstraintBounds {
  const base = chain[0]?.name ?? '';
  const b: ConstraintBounds = {};
  const num = (c: ChainCall): number | null => consts.number(c.args[0]);
  for (const c of chain) {
    const n = num(c);
    switch (c.name) {
      case 'min': case 'gte':
        if (n !== null) b[base === 'string' ? 'minLength' : 'min'] = n;
        break;
      case 'max': case 'lte':
        if (n !== null) b[base === 'string' ? 'maxLength' : 'max'] = n;
        break;
      case 'length':
        if (n !== null) { b.minLength = n; b.maxLength = n; }
        break;
      case 'nonempty': b.minLength = Math.max(b.minLength ?? 0, 1); break;
      case 'nonnegative': b.min = 0; break;
      case 'regex': {
        const pattern = consts.regex(c.args[0]);
        if (pattern !== null) b.pattern = pattern;
        break;
      }
      case 'email': case 'url': case 'uuid': case 'cuid': case 'datetime': case 'ip':
        b.pattern = c.name;
        break;
      case 'optional': case 'nullish': b.required = false; break;
      case 'nullable': b.nullable = true; break;
      case 'enum': {
        const list = c.args[0];
        const values = list?.type === 'array' ? list.namedChildren.map(stringValue).filter((v): v is string => v !== null) : [];
        if (values.length > 0) b.enumValues = values;
        break;
      }
      default: break;
    }
  }
  return b;
}

/** `.oneOf(['a', 'b'])`: the literals, or null when any element is not one (a variable, a spread). */
function literalList(list: SyntaxNode | undefined): string[] | null {
  if (!list || list.type !== 'array') return null;
  const out: string[] = [];
  for (const e of list.namedChildren) {
    if (e.type === 'null' || e.type === 'undefined') continue;
    const text = stringValue(e) ?? (e.type === 'number' ? e.text : null);
    if (text === null) return null;
    out.push(text);
  }
  return out.length > 0 ? out : null;
}

/** Yup: `.max(20)` on a string is a length, on a number a bound; `.required()` on a string also refuses the empty one. */
function yupExtras(chain: ChainCall[]): { customMethods: string[]; customChecks: string[] } {
  const customMethods: string[] = [];
  const customChecks: string[] = [];
  for (const c of chain) {
    const first = c.args[0];
    if (c.name === 'test') customChecks.push(`test:${(first && stringValue(first)) ?? 'inline'}`);
    else if (c.name === 'when') {
      const deps = first?.type === 'array' ? first.namedChildren.map(stringValue).filter((v): v is string => v !== null).join(',') : first ? stringValue(first) : null;
      customChecks.push(`when:${deps ?? 'inline'}`);
    } else if (!YUP_BUILTIN.has(c.name)) customMethods.push(c.name);
  }
  return { customMethods, customChecks };
}

function yupBounds(chain: ChainCall[], consts: Consts): ConstraintBounds {
  const base = chain[0]?.name ?? '';
  const b: ConstraintBounds = {};
  for (const c of chain) {
    const n = consts.number(c.args[0]);
    switch (c.name) {
      case 'min':
        if (n !== null && base === 'string') b.minLength = n;
        else if (n !== null && base === 'number') b.min = n;
        break;
      case 'max':
        if (n !== null && base === 'string') b.maxLength = n;
        else if (n !== null && base === 'number') b.max = n;
        break;
      case 'length':
        if (n !== null && base === 'string') { b.minLength = n; b.maxLength = n; }
        break;
      case 'required':
        b.required = true;
        b.nullable = false;
        if (base === 'string') b.minLength = Math.max(b.minLength ?? 0, 1);
        break;
      case 'notRequired': case 'optional': b.required = false; break;
      case 'nullable': b.nullable = true; break;
      case 'matches': {
        const pattern = consts.regex(c.args[0]);
        if (pattern !== null) b.pattern = pattern;
        break;
      }
      case 'email': case 'url': case 'uuid': b.pattern = c.name; break;
      case 'oneOf': {
        const values = literalList(c.args[0]);
        if (values) b.allowedValues = values;
        break;
      }
      default: break;
    }
  }
  return b;
}

/** The name an owner of a schema is known by: its variable, or when that says nothing (`schema`), the nearest folder that does. */
function schemaOwner(variable: string | undefined, filePath: string): string | undefined {
  if (variable && ownerStem(variable).length > 0) return variable;
  const dirs = filePath.split('/').slice(0, -1).reverse();
  for (const dir of dirs) {
    if (ownerStem(dir).length > 0 && !PATH_NOISE.test(dir)) return dir;
  }
  return variable;
}

/** Folders that name a screen's part, not what the screen is about: `segmentStructure/UpdateForm/ListItem` is about `segmentStructure`. */
const UI_NOISE = /^(?:update|create|edit|new|add|list|item|row|detail|take.?over|import|export|save|confirm|table|grid|dropdown|drawer|dialog)\w*$/i;

/** The owner of a rule read from a component's own code: the nearest folder that says what the code is about. */
function uiOwner(filePath: string): string | undefined {
  const dirs = filePath.split('/').slice(0, -1).reverse();
  for (const dir of dirs) {
    if (ownerStem(dir).length > 0 && !PATH_NOISE.test(dir) && !UI_NOISE.test(dir)) return dir;
  }
  return schemaOwner(undefined, filePath);
}

const PATH_NOISE = /^(?:src|app|lib|libs|utils?|shared|common|components?|domain|pages?|hooks?|ui|use\w*|validat\w*|schemas?|forms?|drawers?|dialogs?|modals?|index|__tests__|test|tests)$/i;

function zodConstraints(root: SyntaxNode, consts: Consts, out: RawConstraint[], schemas: Set<string>, filePath: string): void {
  for (const call of root.descendantsOfType('call_expression')) {
    if (!isChainTop(call)) continue;
    const found = schemaChain(call);
    if (!found || found.calls.length === 0) continue;
    const { calls: chain, library } = found;
    const parent = call.parent;
    if (parent?.type === 'variable_declarator') {
      const name = parent.childForFieldName('name');
      if (name?.type === 'identifier') schemas.add(name.text);
    }
    const base = chain[0]!.name;
    if (library === 'yup' ? base === 'object' || base === 'ref' || base === 'lazy' : base !== 'string' && base !== 'number' && base !== 'enum' && base !== 'bigint') continue;
    let target: string | null = null;
    let owner: string | undefined;
    if (parent?.type === 'pair') {
      target = parent.childForFieldName('key')?.text.replace(/^['"]|['"]$/g, '') ?? null;
      let up: SyntaxNode | null = parent.parent;
      while (up && up.type !== 'variable_declarator') up = up.parent;
      owner = schemaOwner(up?.childForFieldName('name')?.text, filePath);
    } else if (parent?.type === 'variable_declarator') {
      target = parent.childForFieldName('name')?.text ?? null;
    }
    if (!target) continue;
    const normalized = library === 'yup' ? yupBounds(chain, consts) : zodBounds(chain, consts);
    const extras = library === 'yup' ? yupExtras(chain) : { customMethods: [], customChecks: [] };
    const bounded = Object.keys(normalized).some((k) => k !== 'required' && k !== 'nullable') || extras.customMethods.length > 0 || extras.customChecks.length > 0;
    if (!bounded) continue;
    const meta: ConstraintMetadata = {
      tier: 'type',
      ruleKind: Object.keys(normalized).some((k) => k !== 'required' && k !== 'nullable') ? ruleKindOf(normalized) : extras.customChecks.length > 0 ? 'custom_guard' : ruleKindOf(normalized),
      ...(extras.customMethods.length > 0 ? { customMethods: extras.customMethods } : {}),
      ...(extras.customChecks.length > 0 ? { customChecks: extras.customChecks } : {}),
      targetSymbol: target,
      normalizedTarget: '',
      expression: oneLine(call.text),
      normalized,
      origin: library,
      ...(owner ? { owner } : {}),
    };
    out.push({ meta, line: row(call), endLine: endRow(call), column: call.startPosition.column, targetName: target });
  }
}

/**
 * `yup.addMethod(yup.string, 'alphanumericWithSymbols', function (message) { return this.matches(/re/, message); })`:
 * a method of the chain the project defines. The rule carries no field (`normalizedTarget` `*`); where all rules
 * are known, a chain that calls the method takes its pattern (graph/constraint-tiers.ts).
 */
function yupMethodDefinitions(root: SyntaxNode, consts: Consts, out: RawConstraint[]): void {
  for (const call of root.descendantsOfType('call_expression')) {
    const fn = call.childForFieldName('function');
    if (fn?.type !== 'member_expression' || fn.childForFieldName('property')?.text !== 'addMethod') continue;
    const args = call.childForFieldName('arguments')?.namedChildren ?? [];
    const name = args[1] ? stringValue(args[1]) : null;
    const body = args[2];
    if (!name || !body) continue;
    let pattern: string | null = null;
    for (const inner of body.descendantsOfType('call_expression')) {
      const f = inner.childForFieldName('function');
      if (f?.type === 'member_expression' && f.childForFieldName('property')?.text === 'matches') {
        pattern = consts.regex(inner.childForFieldName('arguments')?.namedChildren[0]);
        if (pattern !== null) break;
      }
    }
    if (pattern === null) continue;
    const meta: ConstraintMetadata = {
      tier: 'type',
      ruleKind: 'pattern',
      targetSymbol: name,
      normalizedTarget: '*',
      expression: oneLine(call.text),
      normalized: { pattern },
      origin: 'yup-method',
    };
    out.push({ meta, line: row(call), endLine: endRow(call), column: call.startPosition.column });
  }
}

// -- string-literal unions ---------------------------------------------------

function literalUnion(type: SyntaxNode): string[] | null {
  const members: SyntaxNode[] = [];
  const walk = (n: SyntaxNode): void => {
    if (n.type === 'union_type') for (const c of n.namedChildren) walk(c);
    else members.push(n);
  };
  walk(type.type === 'type_annotation' ? (type.namedChildren[0] ?? type) : type);
  const values: string[] = [];
  for (const m of members) {
    if (m.type === 'literal_type') {
      const inner = m.namedChildren[0];
      const v = inner?.type === 'string' ? stringValue(inner) : null;
      if (v === null) return null;
      values.push(v);
    } else if (!(m.type === 'predefined_type' && (m.text === 'undefined' || m.text === 'null')) && m.text !== 'null' && m.text !== 'undefined') {
      return null;
    }
  }
  return values.length >= 2 ? values : null;
}

function unionConstraints(root: SyntaxNode, out: RawConstraint[]): void {
  const emit = (node: SyntaxNode, target: string, owner: string | undefined, values: string[]): void => {
    const meta: ConstraintMetadata = {
      tier: 'type',
      ruleKind: 'enum',
      targetSymbol: target,
      normalizedTarget: '',
      expression: oneLine(node.text),
      normalized: { enumValues: values },
      origin: 'union-type',
      ...(owner ? { owner } : {}),
    };
    out.push({ meta, line: row(node), endLine: endRow(node), column: node.startPosition.column, targetName: target });
  };
  for (const alias of root.descendantsOfType('type_alias_declaration')) {
    const name = alias.childForFieldName('name')?.text;
    const value = alias.childForFieldName('value');
    const values = value ? literalUnion(value) : null;
    if (name && values) emit(alias, name, undefined, values);
  }
  for (const prop of root.descendantsOfType('property_signature')) {
    const name = prop.childForFieldName('name')?.text.replace(/^['"]|['"]$/g, '');
    const type = prop.childForFieldName('type');
    const values = type ? literalUnion(type) : null;
    if (!name || !values) continue;
    let up: SyntaxNode | null = prop.parent;
    while (up && up.type !== 'interface_declaration' && up.type !== 'type_alias_declaration') up = up.parent;
    emit(prop, name, up?.childForFieldName('name')?.text, values);
  }
}

// -- JSX attributes ----------------------------------------------------------

const JSX_INPUTS = new Set(['input', 'textarea']);
const OBJECT_ATTRIBUTES = new Set(['rules', 'inputProps', 'InputProps', 'slotProps']);
const NESTED_SLOTS = new Set(['htmlInput', 'input']);

function jsxAttributeValue(attr: SyntaxNode, consts: Consts): { text?: string; number?: number; bare: boolean } {
  const value = attr.namedChildren[1];
  if (!value) return { bare: true };
  if (value.type === 'string') return { text: value.text.slice(1, -1), bare: false };
  if (value.type === 'jsx_expression') {
    const inner = value.namedChildren[0];
    if (!inner) return { bare: false };
    const n = consts.number(inner);
    if (n !== null) return { number: n, bare: false };
    const s = stringValue(inner);
    if (s !== null) return { text: s, bare: false };
    if (inner.type === 'true') return { bare: true };
    const re = consts.regex(inner);
    if (re !== null) return { text: re, bare: false };
  }
  return { bare: false };
}

const keyOf = (pair: SyntaxNode): string => pair.childForFieldName('key')?.text.replace(/^['"]|['"]$/g, '') ?? '';

/** `{ value: 20, message: '…' }` or `20`: the number a react-hook-form rule states. */
function ruleNumber(v: SyntaxNode | null | undefined, consts: Consts): number | null {
  if (!v) return null;
  if (v.type === 'object') {
    const inner = v.namedChildren.find((p) => p.type === 'pair' && keyOf(p) === 'value');
    return inner ? consts.number(inner.childForFieldName('value')) : null;
  }
  return consts.number(v);
}

/**
 * The bounds an object of input rules states: react-hook-form's `rules={{ maxLength: { value: 20, message }, required: '…' }}`
 * and `register('f', { … })`, and MUI's `inputProps={{ maxLength: 20 }}` / `slotProps={{ htmlInput: { maxLength: 20 } }}`.
 */
function objectRules(obj: SyntaxNode, consts: Consts): ConstraintBounds {
  const b: ConstraintBounds = {};
  for (const pair of obj.namedChildren) {
    if (pair.type !== 'pair') continue;
    const key = keyOf(pair);
    const value = pair.childForFieldName('value');
    if (key === 'maxLength' || key === 'minLength' || key === 'max' || key === 'min') {
      const n = ruleNumber(value, consts);
      if (n !== null) b[key] = n;
    } else if (key === 'pattern') {
      const inner = value?.type === 'object' ? value.namedChildren.find((p) => p.type === 'pair' && keyOf(p) === 'value')?.childForFieldName('value') : value;
      const re = consts.regex(inner);
      if (re !== null) b.pattern = re;
    } else if (key === 'required') {
      if (value && value.type !== 'false') { b.required = true; b.nullable = false; }
    } else if (NESTED_SLOTS.has(key) && value?.type === 'object') {
      Object.assign(b, objectRules(value, consts));
    }
  }
  return b;
}

/** The nearest enclosing element that names the field (`<Controller name="nameJa" render={() => <TextField … />} />`). */
function enclosingFieldName(el: SyntaxNode): string | null {
  for (let up: SyntaxNode | null = el.parent; up; up = up.parent) {
    if (up.type !== 'jsx_element' && up.type !== 'jsx_self_closing_element') continue;
    const opening = up.type === 'jsx_element' ? up.namedChildren.find((c) => c.type === 'jsx_opening_element') : up;
    for (const a of opening?.namedChildren ?? []) {
      if (a.type === 'jsx_attribute' && a.namedChildren[0]?.text === 'name') {
        const v = a.namedChildren[1];
        if (v?.type === 'string') return v.text.slice(1, -1);
      }
    }
  }
  return null;
}

function jsxConstraints(root: SyntaxNode, consts: Consts, out: RawConstraint[]): void {
  for (const el of root.descendantsOfType(['jsx_self_closing_element', 'jsx_opening_element'])) {
    const tag = el.childForFieldName('name')?.text;
    if (!tag) continue;
    const isInput = JSX_INPUTS.has(tag);
    const attrs = new Map<string, ReturnType<typeof jsxAttributeValue>>();
    const b: ConstraintBounds = {};
    for (const child of el.namedChildren) {
      if (child.type !== 'jsx_attribute') continue;
      const name = child.namedChildren[0]?.text;
      if (!name) continue;
      attrs.set(name, jsxAttributeValue(child, consts));
      if (OBJECT_ATTRIBUTES.has(name)) {
        const object = child.namedChildren[1]?.namedChildren[0];
        if (object?.type === 'object') Object.assign(b, objectRules(object, consts));
      }
    }
    const target = attrs.get('name')?.text ?? (isInput ? attrs.get('id')?.text : undefined) ?? (hasBounds(b) || attrs.has('maxLength') || attrs.has('minLength') ? enclosingFieldName(el) ?? undefined : undefined);
    if (!target) continue;
    const num = (k: string): number | undefined => {
      const a = attrs.get(k);
      if (!a) return undefined;
      if (a.number !== undefined) return a.number;
      const v = a.text !== undefined ? Number(a.text) : NaN;
      return Number.isFinite(v) ? v : undefined;
    };
    const set = <K extends 'minLength' | 'maxLength' | 'min' | 'max'>(key: K): void => {
      const v = num(key);
      if (v !== undefined) b[key] = v;
    };
    set('minLength');
    set('maxLength');
    if (isInput) {
      set('min');
      set('max');
      const pattern = attrs.get('pattern')?.text;
      if (pattern !== undefined) b.pattern = pattern;
      if (attrs.has('required')) { b.required = true; b.nullable = false; }
    }
    if (!hasBounds(b)) continue;
    const meta: ConstraintMetadata = {
      tier: 'value',
      ruleKind: ruleKindOf(b),
      targetSymbol: target,
      normalizedTarget: '',
      expression: oneLine(el.text),
      normalized: b,
      origin: isInput ? 'jsx-attr' : 'jsx-props',
    };
    out.push({ meta, line: row(el), endLine: endRow(el), column: el.startPosition.column });
  }
}

/** `register('nameJa', { maxLength: 100, required: true })`. */
function registerConstraints(root: SyntaxNode, consts: Consts, out: RawConstraint[]): void {
  for (const call of root.descendantsOfType('call_expression')) {
    const fn = call.childForFieldName('function');
    const callee = fn?.type === 'member_expression' ? fn.childForFieldName('property')?.text : fn?.text;
    if (callee !== 'register') continue;
    const [name, options] = call.childForFieldName('arguments')?.namedChildren ?? [];
    const target = name ? stringValue(name) : null;
    if (!target || options?.type !== 'object') continue;
    const b = objectRules(options, consts);
    if (!hasBounds(b)) continue;
    const meta: ConstraintMetadata = {
      tier: 'value',
      ruleKind: ruleKindOf(b),
      targetSymbol: target,
      normalizedTarget: '',
      expression: oneLine(call.text),
      normalized: b,
      origin: 'react-hook-form',
    };
    out.push({ meta, line: row(call), endLine: endRow(call), column: call.startPosition.column });
  }
}

// -- validators --------------------------------------------------------------

function validatorBindings(root: SyntaxNode, schemas: Set<string>, out: RawBinding[]): void {
  for (const call of root.descendantsOfType('call_expression')) {
    const fn = call.childForFieldName('function');
    if (!fn) continue;
    if (fn.type === 'member_expression') {
      const object = fn.childForFieldName('object');
      const method = fn.childForFieldName('property')?.text ?? '';
      if (object?.type === 'identifier' && PARSE_METHODS.has(method) && (schemas.has(object.text) || /Schema$/.test(object.text))) {
        out.push({ validator: object.text, line: row(call) });
      }
    } else if (fn.type === 'identifier' && /^validate[A-Z0-9_]/.test(fn.text)) {
      out.push({ validator: fn.text, line: row(call) });
    }
  }
}

export function extractTsConstraints(root: SyntaxNode, filePath = ''): TsConstraintOutput {
  const consts = new Consts(root);
  const raws: RawConstraint[] = [];
  const bindings: RawBinding[] = [];
  const schemas = new Set<string>();
  ifGuards(root, consts, raws, filePath);
  comparisonFlags(root, consts, raws, filePath);
  zodConstraints(root, consts, raws, schemas, filePath);
  unionConstraints(root, raws);
  jsxConstraints(root, consts, raws);
  registerConstraints(root, consts, raws);
  yupMethodDefinitions(root, consts, raws);
  validatorBindings(root, schemas, bindings);
  for (const r of raws) if (r.meta.origin !== 'yup-method') r.meta.normalizedTarget = normalizeFieldToken(r.meta.targetSymbol);
  raws.sort((a, b) => a.line - b.line || a.column - b.column);
  return { raws, bindings };
}
