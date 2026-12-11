/**
 * Kotlin constraints, read from the syntax tree:
 *
 *  - type: Bean Validation annotations (`@Size`, `@Min`, `@Max`, `@Pattern`,
 *    `@NotBlank`, `@NotNull`, `@NotEmpty`, `@Range`, `@Email`) on the primary
 *    constructor's parameters and on class properties, one rule per field;
 *  - value: `require(...)` / `check(...)` preconditions, and a `when (x)` whose
 *    `else` throws;
 *  - db: jOOQ's `createField(DSL.name("c"), SQLDataType.VARCHAR(n).nullable(false))`
 *    and `DSL.constraint(...).check(...)`, read as text, since they are string
 *    arguments to calls and not declarations a grammar could name.
 *
 * A function that takes a parameter whose class carries rules is bound to the
 * class (`validates`), so the contract a handler enforces is one edge away.
 */

import type { Node as SyntaxNode } from 'web-tree-sitter';
import type { ConstraintBounds, ConstraintMetadata, ConstraintRuleKind } from '../../types';
import { normalizeFieldToken, oneLine, type RawBinding, type RawConstraint } from './shared';

export interface KotlinConstraintOutput {
  raws: RawConstraint[];
  bindings: RawBinding[];
}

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

const childOfType = (n: SyntaxNode, type: string): SyntaxNode | undefined => n.namedChildren.find((c) => c.type === type);

function kotlinString(n: SyntaxNode | undefined): string | null {
  if (!n || n.type !== 'string_literal') return null;
  return n.text.replace(/^"""|"""$|^"|"$/g, '').replace(/\\(["\\$])/g, '$1');
}

function intOf(n: SyntaxNode | undefined): number | null {
  if (!n) return null;
  const text = n.text.replace(/_/g, '').replace(/[Ll]$/, '');
  if (n.type !== 'integer_literal' && n.type !== 'long_literal' && !/^-?\d+$/.test(text)) {
    if (n.type === 'prefix_expression' && /^-\d+[Ll]?$/.test(n.text.replace(/_/g, ''))) return Number(n.text.replace(/_/g, '').replace(/[Ll]$/, ''));
    return null;
  }
  const v = Number(text);
  return Number.isFinite(v) ? v : null;
}

interface AnnotationArgs {
  named: Map<string, SyntaxNode>;
  positional: SyntaxNode[];
}

function annotationOf(a: SyntaxNode): { name: string; args: AnnotationArgs } | null {
  const invocation = childOfType(a, 'constructor_invocation');
  const type = invocation ? childOfType(invocation, 'user_type') : childOfType(a, 'user_type');
  const name = type?.text.split('.').pop();
  if (!name) return null;
  const args: AnnotationArgs = { named: new Map(), positional: [] };
  const list = invocation ? childOfType(invocation, 'value_arguments') : undefined;
  for (const arg of list?.namedChildren ?? []) {
    if (arg.type !== 'value_argument') continue;
    const [first, second] = arg.namedChildren;
    if (first?.type === 'simple_identifier' && second && arg.children.some((c) => c.type === '=')) args.named.set(first.text, second);
    else if (first) args.positional.push(first);
  }
  return { name, args };
}

const argOf = (args: AnnotationArgs, key: string, position = 0): SyntaxNode | undefined => args.named.get(key) ?? args.positional[position];

function applyAnnotation(name: string, args: AnnotationArgs, b: ConstraintBounds): boolean {
  switch (name) {
    case 'Size':
    case 'Length': {
      const min = intOf(args.named.get('min'));
      const max = intOf(args.named.get('max'));
      if (min !== null) b.minLength = min;
      if (max !== null) b.maxLength = max;
      return min !== null || max !== null;
    }
    case 'NotBlank':
    case 'NotEmpty':
      b.minLength = Math.max(b.minLength ?? 0, 1);
      b.required = true;
      b.nullable = false;
      return true;
    case 'NotNull':
      b.required = true;
      b.nullable = false;
      return true;
    case 'Min': case 'Max': {
      const v = intOf(argOf(args, 'value'));
      if (v === null) return false;
      b[name === 'Min' ? 'min' : 'max'] = v;
      return true;
    }
    case 'DecimalMin': case 'DecimalMax': {
      const v = Number(kotlinString(argOf(args, 'value')));
      if (!Number.isFinite(v)) return false;
      b[name === 'DecimalMin' ? 'min' : 'max'] = v;
      return true;
    }
    case 'PositiveOrZero': b.min = 0; return true;
    case 'Positive': b.min = 1; return true;
    case 'Range': {
      const min = intOf(args.named.get('min'));
      const max = intOf(args.named.get('max'));
      if (min !== null) b.min = min;
      if (max !== null) b.max = max;
      return min !== null || max !== null;
    }
    case 'Pattern': {
      const pattern = kotlinString(args.named.get('regexp') ?? args.positional[0]);
      if (pattern === null) return false;
      b.pattern = pattern;
      return true;
    }
    case 'Email': b.pattern = 'email'; return true;
    default: return false;
  }
}

function enclosingClassName(n: SyntaxNode): string | undefined {
  let up: SyntaxNode | null = n.parent;
  while (up && up.type !== 'class_declaration' && up.type !== 'object_declaration') up = up.parent;
  return up ? childOfType(up, 'type_identifier')?.text : undefined;
}

const WRAPPED_MEMBERS = new Set(['value', 'values']);

/** A rule on the `value` (or the `values` list) of a wrapper class is a rule on the field the class stands for: `SegmentNameJa::value` is `segmentNameJa`, `SegmentKeys::values` is `segmentKeys`. */
function wrapperTarget(subject: string, owner: string | undefined): { target: string; valueObject?: true } {
  if (!WRAPPED_MEMBERS.has(subject) || !owner) return { target: subject };
  return { target: owner.charAt(0).toLowerCase() + owner.slice(1), valueObject: true };
}

function beanValidation(root: SyntaxNode, raws: RawConstraint[], constrained: Set<string>): void {
  const declarations = [...root.descendantsOfType('class_parameter'), ...root.descendantsOfType('property_declaration')];
  for (const decl of declarations) {
    const modifiers = childOfType(decl, 'modifiers');
    if (!modifiers) continue;
    const name = decl.type === 'class_parameter'
      ? childOfType(decl, 'simple_identifier')?.text
      : childOfType(childOfType(decl, 'variable_declaration') ?? decl, 'simple_identifier')?.text;
    if (!name) continue;
    const bounds: ConstraintBounds = {};
    let any = false;
    for (const a of modifiers.namedChildren) {
      if (a.type !== 'annotation') continue;
      const ann = annotationOf(a);
      if (ann && applyAnnotation(ann.name, ann.args, bounds)) any = true;
    }
    if (!any) continue;
    const typeNode = decl.type === 'class_parameter'
      ? decl.namedChildren.find((c) => c.type === 'user_type' || c.type === 'nullable_type')
      : childOfType(decl, 'variable_declaration')?.namedChildren.find((c) => c.type === 'user_type' || c.type === 'nullable_type');
    const valueType = typeNode?.text;
    if (valueType?.endsWith('?') && bounds.nullable === undefined) bounds.nullable = true;
    const owner = enclosingClassName(decl);
    const wrapped = wrapperTarget(name, owner);
    const meta: ConstraintMetadata = {
      tier: 'type',
      ruleKind: ruleKindOf(bounds),
      targetSymbol: wrapped.target,
      normalizedTarget: normalizeFieldToken(wrapped.target),
      ...(wrapped.valueObject ? { valueObject: true } : {}),
      expression: oneLine(`${modifiers.text} ${decl.type === 'class_parameter' ? '' : 'val '}${name}${valueType ? `: ${valueType}` : ''}`),
      normalized: bounds,
      origin: 'bean-validation',
      ...(owner ? { owner } : {}),
      ...(valueType ? { valueType } : {}),
    };
    raws.push({ meta, line: row(decl), endLine: endRow(decl), column: decl.startPosition.column, targetName: name });
    if (owner) constrained.add(owner);
  }
}

// -- require / check / when ---------------------------------------------------

const PRECONDITIONS: Record<string, string> = {
  require: 'IllegalArgumentException',
  requireNotNull: 'IllegalArgumentException',
  check: 'IllegalStateException',
  checkNotNull: 'IllegalStateException',
};

const lastSegment = (expr: string): string | null => {
  const cleaned = expr.replace(/[!?]/g, '').replace(/\(\s*\)/g, '').trim();
  const last = cleaned.split('.').pop();
  return last && /^[A-Za-z_]\w*$/.test(last) ? last : null;
};

/** The bounds of a precondition's condition: it states the VALID region, so `<= 64` is a maximum. */
function parseCondition(text: string): Map<string, ConstraintBounds> {
  const out = new Map<string, ConstraintBounds>();
  const at = (s: string): ConstraintBounds => {
    let b = out.get(s);
    if (!b) out.set(s, (b = {}));
    return b;
  };
  for (const part of text.split(/&&/)) {
    const trimmed = part.trim();
    const p = trimmed.startsWith('(') && trimmed.endsWith(')') ? trimmed.slice(1, -1).trim() : trimmed;
    let m = /^(.+?)\s+in\s+(-?\d+)\s*(\.\.<|\.\.|until)\s*(-?\d+)$/.exec(p);
    if (m) {
      const length = /\.(?:length|size)$/.test(m[1]!);
      const subject = lastSegment(length ? m[1]!.replace(/\.(?:length|size)$/, '') : m[1]!);
      if (subject) {
        const b = at(subject);
        const lo = Number(m[2]);
        const hi = m[3] === '..' ? Number(m[4]) : Number(m[4]) - 1;
        if (length) { b.minLength = lo; b.maxLength = hi; } else { b.min = lo; b.max = hi; }
      }
      continue;
    }
    m = /^(.+?)\s*(<=|>=|<|>)\s*(-?\d+)$/.exec(p);
    if (m) {
      const length = /\.(?:length|size)$/.test(m[1]!);
      const subject = lastSegment(length ? m[1]!.replace(/\.(?:length|size)$/, '') : m[1]!);
      if (subject) {
        const n = Number(m[3]);
        const b = at(subject);
        const lo = length ? 'minLength' : 'min';
        const hi = length ? 'maxLength' : 'max';
        if (m[2] === '<=') b[hi] = n;
        else if (m[2] === '<') b[hi] = n - 1;
        else if (m[2] === '>=') b[lo] = n;
        else b[lo] = n + 1;
      }
      continue;
    }
    m = /^(.+?)\.(?:isNotBlank|isNotEmpty)\(\s*\)$/.exec(p);
    if (m) {
      const subject = lastSegment(m[1]!);
      if (subject) Object.assign(at(subject), { minLength: 1, required: true, nullable: false });
      continue;
    }
    m = /^(.+?)\s*!=\s*null$/.exec(p);
    if (m) {
      const subject = lastSegment(m[1]!);
      if (subject) Object.assign(at(subject), { required: true, nullable: false });
      continue;
    }
    m = /^(.+?)\.matches\(\s*Regex\(\s*"((?:[^"\\]|\\.)*)"\s*\)\s*\)$/.exec(p) ?? /^Regex\(\s*"((?:[^"\\]|\\.)*)"\s*\)\.matches\(\s*(.+?)\s*\)$/.exec(p);
    if (m) {
      const swapped = p.startsWith('Regex');
      const subject = lastSegment(swapped ? m[2]! : m[1]!);
      if (subject) at(subject).pattern = (swapped ? m[1]! : m[2]!).replace(/\\(["\\$])/g, '$1');
    }
  }
  return out;
}

function messageOf(call: SyntaxNode): string | null {
  const strings = call.descendantsOfType('string_literal');
  return strings.length > 0 ? kotlinString(strings[strings.length - 1]) : null;
}

function preconditions(root: SyntaxNode, raws: RawConstraint[]): void {
  for (const call of root.descendantsOfType('call_expression')) {
    const callee = call.namedChildren[0];
    if (!callee || callee.type !== 'simple_identifier') continue;
    const exception = PRECONDITIONS[callee.text];
    if (!exception) continue;
    const suffix = childOfType(call, 'call_suffix');
    const args = suffix ? childOfType(suffix, 'value_arguments') : undefined;
    const first = args?.namedChildren.find((c) => c.type === 'value_argument');
    if (!first) continue;
    const message = messageOf(call);
    const action = `throw ${exception}${message ? `("${message.slice(0, 80)}")` : ''}`;
    const condition = first.text;
    const parsed = callee.text.endsWith('NotNull')
      ? new Map<string, ConstraintBounds>([[lastSegment(condition) ?? '', { required: true, nullable: false }]])
      : parseCondition(condition);
    for (const [subject, normalized] of parsed) {
      if (!subject || Object.keys(normalized).length === 0) continue;
      const wrapped = wrapperTarget(subject, WRAPPED_MEMBERS.has(subject) ? enclosingClassName(call) : undefined);
      const meta: ConstraintMetadata = {
        tier: 'value',
        ruleKind: ruleKindOf(normalized),
        targetSymbol: wrapped.target,
        normalizedTarget: normalizeFieldToken(wrapped.target),
        ...(wrapped.valueObject ? { owner: enclosingClassName(call)!, valueObject: true } : {}),
        expression: oneLine(`${callee.text}(${condition})`),
        normalized,
        origin: callee.text,
        deviationAction: action,
        deviationLine: row(call),
      };
      raws.push({ meta, line: row(call), endLine: endRow(call), column: call.startPosition.column, targetName: subject, deviation: { action, line: row(call) } });
    }
  }
}

function whenBranches(root: SyntaxNode, raws: RawConstraint[]): void {
  for (const w of root.descendantsOfType('when_expression')) {
    const subjectNode = childOfType(w, 'when_subject');
    const subjectText = subjectNode?.namedChildren[0]?.text;
    const subject = subjectText ? lastSegment(subjectText) : null;
    if (!subject) continue;
    const entries = w.namedChildren.filter((c) => c.type === 'when_entry');
    const otherwise = entries.find((e) => e.children.some((c) => c.type === 'else'));
    const thrown = otherwise ? childOfType(otherwise, 'control_structure_body') : undefined;
    if (!otherwise || !thrown || !/^throw\b/.test(thrown.text.trim())) continue;
    const values: string[] = [];
    const bounds: ConstraintBounds = {};
    for (const e of entries) {
      if (e === otherwise) continue;
      for (const cond of e.namedChildren.filter((c) => c.type === 'when_condition')) {
        const text = cond.text.trim();
        const range = /^in\s+(-?\d+)\s*(\.\.<|\.\.|until)\s*(-?\d+)$/.exec(text);
        if (range) {
          const lo = Number(range[1]);
          const hi = range[2] === '..' ? Number(range[3]) : Number(range[3]) - 1;
          bounds.min = Math.min(bounds.min ?? lo, lo);
          bounds.max = Math.max(bounds.max ?? hi, hi);
          continue;
        }
        const literal = kotlinString(cond.namedChildren[0]) ?? (intOf(cond.namedChildren[0]) !== null ? text : null);
        if (literal !== null) values.push(literal);
      }
    }
    if (values.length > 0) bounds.allowedValues = values;
    if (Object.keys(bounds).length === 0) continue;
    const action = oneLine(thrown.text).slice(0, 120);
    const meta: ConstraintMetadata = {
      tier: 'value',
      ruleKind: ruleKindOf(bounds),
      targetSymbol: subject,
      normalizedTarget: normalizeFieldToken(subject),
      expression: oneLine(`when (${subjectText}) { … else -> ${thrown.text} }`),
      normalized: bounds,
      origin: 'when',
      deviationAction: action,
      deviationLine: row(thrown),
    };
    raws.push({ meta, line: row(w), endLine: endRow(w), column: w.startPosition.column, targetName: subject, deviation: { action, line: row(thrown) } });
  }
}

// -- Valiktor ------------------------------------------------------------------

/** `const val MAX = 200`: the integer constants a file names, which are all a rule's argument can be besides a literal. */
function intConstants(source: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of source.matchAll(/\bconst\s+val\s+(\w+)\s*(?::\s*\w+)?\s*=\s*(-?\d[\d_]*)[Ll]?\b/g)) out.set(m[1]!, Number(m[2]!.replace(/_/g, '')));
  return out;
}

function valiktorBounds(chain: string, constants: ReadonlyMap<string, number>): ConstraintBounds {
  const b: ConstraintBounds = {};
  const num = (arg: string | undefined): number | null => {
    if (arg === undefined) return null;
    const text = arg.replace(/^\s*\w+\s*=(?!=)/, '').trim();
    const literal = text.replace(/(?<=\d)_(?=\d)/g, '').replace(/[Ll]$/, '');
    if (/^-?\d+$/.test(literal)) return Number(literal);
    return constants.get(text.split('.').pop() ?? '') ?? null;
  };
  const named = (args: string[], key: string, position: number): string | undefined =>
    args.find((a) => new RegExp(`^\\s*${key}\\s*=(?!=)`).test(a)) ?? (args[position] && !/^\s*\w+\s*=(?!=)/.test(args[position]!) ? args[position] : undefined);
  let rest = chain;
  for (;;) {
    const head = /^\s*\.\s*(\w+)\s*/.exec(rest);
    if (!head) break;
    rest = rest.slice(head[0].length);
    let args: string[] = [];
    if (rest.startsWith('(')) {
      const call = balanced(rest, 0);
      if (!call) break;
      args = call.inner.trim() === '' ? [] : splitArgs(call.inner);
      rest = rest.slice(call.end);
    }
    const fn = head[1]!;
    const one = num(args[0]);
    switch (fn) {
      case 'hasSize': {
        const range = /^\s*(-?\w+)\s*\.\.\s*(-?\w+)\s*$/.exec(args[0] ?? '');
        const lo = range ? num(range[1]) : num(named(args, 'min', 0));
        const hi = range ? num(range[2]) : num(named(args, 'max', 1));
        if (lo !== null && lo > 0) b.minLength = lo;
        if (hi !== null) b.maxLength = hi;
        break;
      }
      case 'isNotBlank': case 'isNotEmpty':
        b.minLength = Math.max(b.minLength ?? 0, 1);
        b.required = true;
        b.nullable = false;
        break;
      case 'isNotNull':
        b.required = true;
        b.nullable = false;
        break;
      case 'isBetween': {
        const lo = num(args[0]);
        const hi = num(args[1]);
        if (lo !== null) b.min = lo;
        if (hi !== null) b.max = hi;
        break;
      }
      case 'isGreaterThan': if (one !== null) b.min = one + 1; break;
      case 'isGreaterThanOrEqualTo': if (one !== null) b.min = one; break;
      case 'isLessThan': if (one !== null) b.max = one - 1; break;
      case 'isLessThanOrEqualTo': if (one !== null) b.max = one; break;
      case 'isPositive': b.min = 1; break;
      case 'isEmail': b.pattern = 'email'; break;
      case 'matches': {
        const pattern = /Regex\(\s*"((?:[^"\\]|\\.)*)"\s*\)/.exec(args[0] ?? '')?.[1] ?? /^\s*"((?:[^"\\]|\\.)*)"\s*\.toRegex\(\)/.exec(args[0] ?? '')?.[1];
        if (pattern !== undefined) b.pattern = pattern.replace(/\\(["\\$])/g, '$1');
        break;
      }
      case 'isIn': {
        const values = args.map((a) => kotlinStringText(a) ?? (/^-?\d+$/.test(a.trim()) ? a.trim() : null)).filter((v): v is string => v !== null);
        if (values.length > 0 && values.length === args.length) b.allowedValues = values;
        break;
      }
      default: break;
    }
  }
  return b;
}

const kotlinStringText = (text: string): string | null => {
  const m = /^\s*"((?:[^"\\]|\\.)*)"\s*$/.exec(text);
  return m ? m[1]!.replace(/\\(["\\$])/g, '$1') : null;
};

/**
 * Valiktor: `validate(Segment::description).hasSize(0, MAX)` and the rules chained after it. The argument of a
 * rule is read when it is a literal or a `const val` of the same file, and the rule is dropped otherwise. The
 * property is named by the class that owns it, so a wrapper (`SegmentNameJa::value`) is a rule of `value`.
 */
function valiktor(root: SyntaxNode, source: string, raws: RawConstraint[]): void {
  if (!/\bvalidate\s*\(/.test(source)) return;
  const constants = intConstants(source);
  for (const call of root.descendantsOfType('call_expression')) {
    const callee = call.namedChildren[0];
    if (!callee || callee.type !== 'simple_identifier' || callee.text !== 'validate') continue;
    const reference = /^\s*\(\s*([\w.]*)::(\w+)\s*\)$/.exec(childOfType(call, 'call_suffix')?.text ?? '');
    if (!reference) continue;
    let top = call;
    for (;;) {
      const nav = top.parent;
      const outer = nav?.parent;
      if (nav?.type === 'navigation_expression' && nav.namedChildren[0]?.id === top.id && outer?.type === 'call_expression' && outer.namedChildren[0]?.id === nav.id) top = outer;
      else break;
    }
    const bounds = valiktorBounds(top.text.slice(call.text.length), constants);
    if (Object.keys(bounds).length === 0) continue;
    const subject = reference[2]!;
    const owner = reference[1] && /^[A-Z]/.test(reference[1]) ? reference[1].split('.').pop()! : enclosingClassName(call);
    const wrapped = wrapperTarget(subject, owner);
    const action = 'throw ConstraintViolationException';
    const meta: ConstraintMetadata = {
      tier: 'value',
      ruleKind: ruleKindOf(bounds),
      targetSymbol: wrapped.target,
      normalizedTarget: normalizeFieldToken(wrapped.target),
      ...(wrapped.valueObject ? { valueObject: true } : {}),
      expression: oneLine(top.text),
      normalized: bounds,
      origin: 'valiktor',
      ...(owner ? { owner } : {}),
      deviationAction: action,
      deviationLine: row(top),
    };
    raws.push({ meta, line: row(top), endLine: endRow(top), column: top.startPosition.column, targetName: subject, deviation: { action, line: row(top) } });
  }
}

// -- functions that take a validated class ------------------------------------

function parameterBindings(root: SyntaxNode, constrained: ReadonlySet<string>, out: RawBinding[]): void {
  if (constrained.size === 0) return;
  for (const fn of root.descendantsOfType('function_declaration')) {
    const params = childOfType(fn, 'function_value_parameters');
    for (const p of params?.namedChildren ?? []) {
      if (p.type !== 'parameter') continue;
      const type = p.namedChildren.find((c) => c.type === 'user_type' || c.type === 'nullable_type')?.text.replace(/\?$/, '');
      if (type && constrained.has(type)) out.push({ validator: type, line: row(fn) });
    }
  }
}

// -- jOOQ ----------------------------------------------------------------------

/** The text inside the parentheses that open at `open`, and the offset after the closing one. */
function balanced(source: string, open: number): { inner: string; end: number } | null {
  let depth = 0;
  let quote = '';
  for (let i = open; i < source.length; i++) {
    const c = source[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return { inner: source.slice(open + 1, i), end: i + 1 };
  }
  return null;
}

function splitArgs(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts.map((p) => p.trim());
}

/**
 * The table a generated jOOQ class stands for. The generator writes it in the class's no-argument
 * constructor, `constructor(): this(DSL.name("table"), null, …)`; a hand-written table passes it to
 * `TableImpl<…>(DSL.name("table"))`. Anything else gives no table, never a guess: the first
 * `DSL.name` in a generated file after the header is a column.
 */
function jooqTableName(source: string): string | undefined {
  return (
    /\bconstructor\s*\(\s*\)\s*:\s*this\s*\(\s*DSL\.name\(\s*"([^"]+)"\s*\)/.exec(source)?.[1] ??
    /\bTableImpl\s*<[^>]*>\s*\(\s*DSL\.name\(\s*"([^"]+)"\s*\)/.exec(source)?.[1]
  );
}

export function jooqConstraints(source: string, lineAtOffset: (offset: number) => number): RawConstraint[] {
  const raws: RawConstraint[] = [];
  const table = jooqTableName(source);
  const dsl = /(?:DSL\.)?name\(\s*"([^"]+)"\s*\)/;
  for (const m of source.matchAll(/\bcreateField\s*\(/g)) {
    const open = m.index! + m[0].length - 1;
    const call = balanced(source, open);
    if (!call) continue;
    const [nameArg, typeArg] = splitArgs(call.inner);
    const column = nameArg ? dsl.exec(nameArg)?.[1] : undefined;
    const type = typeArg ? /SQLDataType\.(\w+)/.exec(typeArg) : null;
    if (!column || !type) continue;
    const bounds: ConstraintBounds = {};
    const length = /SQLDataType\.\w+\(\s*(\d+)/.exec(typeArg!) ?? /\.length\(\s*(\d+)\s*\)/.exec(typeArg!);
    if (length && /CHAR|BINARY/i.test(type[1]!)) bounds.maxLength = Number(length[1]);
    if (/\.nullable\(\s*false\s*\)/.test(typeArg!)) bounds.nullable = false;
    const enumType = /\.asEnumDataType\(\s*([\w.]+?)::class\.java/.exec(typeArg!)?.[1]?.split('.').pop();
    const line = lineAtOffset(m.index!);
    const meta: ConstraintMetadata = {
      tier: 'db',
      ruleKind: ruleKindOf(bounds),
      targetSymbol: column,
      normalizedTarget: normalizeFieldToken(column),
      expression: oneLine(`createField(${call.inner})`),
      normalized: bounds,
      origin: 'jooq',
      ...(table ? { owner: table } : {}),
      ...(enumType ? { enumType } : {}),
      sqlType: `${type[1]}${bounds.maxLength !== undefined ? `(${bounds.maxLength})` : ''}`,
    };
    raws.push({ meta, line, endLine: lineAtOffset(call.end), column: 0 });
  }
  for (const m of source.matchAll(/\bconstraint\s*\([^)]*\)\s*\.check\s*\(/g)) {
    const open = m.index! + m[0].length - 1;
    const call = balanced(source, open);
    if (!call) continue;
    const text = call.inner;
    const column = /name\(\s*"([^"]+)"\s*\)/.exec(text)?.[1];
    if (!column) continue;
    const bounds: ConstraintBounds = {};
    const len = /\.length\(\s*\)\s*\.(le|lt|ge|gt)\(\s*(\d+)\s*\)/.exec(text);
    if (len) {
      const n = Number(len[2]);
      if (len[1] === 'le') bounds.maxLength = n;
      else if (len[1] === 'lt') bounds.maxLength = n - 1;
      else if (len[1] === 'ge') bounds.minLength = n;
      else bounds.minLength = n + 1;
    } else {
      const between = /\.between\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/.exec(text);
      const cmp = /\.(le|lt|ge|gt)\(\s*(-?\d+)\s*\)/.exec(text);
      if (between) { bounds.min = Number(between[1]); bounds.max = Number(between[2]); }
      else if (cmp) {
        const n = Number(cmp[2]);
        if (cmp[1] === 'le') bounds.max = n;
        else if (cmp[1] === 'lt') bounds.max = n - 1;
        else if (cmp[1] === 'ge') bounds.min = n;
        else bounds.min = n + 1;
      }
    }
    if (Object.keys(bounds).length === 0) continue;
    const line = lineAtOffset(m.index!);
    const meta: ConstraintMetadata = {
      tier: 'db',
      ruleKind: ruleKindOf(bounds),
      targetSymbol: column,
      normalizedTarget: normalizeFieldToken(column),
      expression: oneLine(`check(${text})`),
      normalized: bounds,
      origin: 'jooq',
      ...(table ? { owner: table } : {}),
      statement: 'CHECK',
    };
    raws.push({ meta, line, endLine: lineAtOffset(call.end), column: 0 });
  }
  raws.push(...jooqKeyConstraints(source, table, lineAtOffset));
  return raws;
}

/**
 * The primary and unique keys a generated table class declares: `Internal.createUniqueKey(T.T, DSL.name("KEY_t_x"),
 * arrayOf(T.T.A, T.T.B), true)`. The columns are constants of the table; they are mapped back to column names
 * through the `val A = createField(DSL.name("a"), …)` declarations of the same file, and a key with a column
 * that cannot be mapped is left out rather than guessed.
 */
function jooqKeyConstraints(source: string, table: string | undefined, lineAtOffset: (offset: number) => number): RawConstraint[] {
  const raws: RawConstraint[] = [];
  if (!table) return raws;
  const columnOf = new Map<string, string>();
  for (const m of source.matchAll(/\bval\s+(\w+)\s*:[^=\n]*=\s*createField\s*\(\s*(?:DSL\.)?name\(\s*"([^"]+)"\s*\)/g)) columnOf.set(m[1]!, m[2]!);
  for (const m of source.matchAll(/\bcreateUniqueKey\s*\(/g)) {
    const call = balanced(source, m.index! + m[0].length - 1);
    if (!call) continue;
    const [, nameArg, columnsArg] = splitArgs(call.inner);
    const keyName = nameArg ? /name\(\s*"([^"]+)"\s*\)/.exec(nameArg)?.[1] : undefined;
    const list = columnsArg ? /\barrayOf\s*\(/.exec(columnsArg) : null;
    const columnList = list ? balanced(columnsArg!, list.index + list[0].length - 1) : null;
    if (!keyName || !columnList) continue;
    const columns = splitArgs(columnList.inner).map((a) => columnOf.get(a.split('.').pop() ?? ''));
    if (columns.length === 0 || columns.some((c) => c === undefined)) continue;
    const cols = columns as string[];
    const primary = /_PRIMARY$/.test(keyName);
    const prefix = `KEY_${table}_`;
    const meta: ConstraintMetadata = {
      tier: 'db',
      ruleKind: primary ? 'primary_key' : 'unique',
      targetSymbol: cols.join(','),
      normalizedTarget: cols.map(normalizeFieldToken).join(','),
      expression: oneLine(`createUniqueKey(${call.inner})`),
      normalized: {},
      origin: 'jooq',
      owner: table,
      statement: 'KEY',
      keyColumns: cols,
      keyName: primary ? 'PRIMARY' : keyName.startsWith(prefix) ? keyName.slice(prefix.length) : keyName,
    };
    raws.push({ meta, line: lineAtOffset(m.index!), endLine: lineAtOffset(call.end), column: 0 });
  }
  return raws;
}

/**
 * A generated jOOQ enum (`enum class X(val literal: String) : EnumType`): the allowed values of every
 * column that names it with `asEnumDataType`. Joined to the columns by class name in resolution.
 */
export function jooqEnumConstraints(source: string, lineAtOffset: (offset: number) => number): RawConstraint[] {
  const raws: RawConstraint[] = [];
  for (const m of source.matchAll(/\benum\s+class\s+(\w+)\s*\((?:[^()]|\([^()]*\))*\)\s*:\s*[\w.,\s]*\bEnumType\b[^{]*\{/g)) {
    const bodyStart = m.index! + m[0].length;
    const semi = source.indexOf(';', bodyStart);
    const entries = source.slice(bodyStart, semi < 0 ? source.length : semi);
    const values = [...entries.matchAll(/(?:`[^`]*`|\w+)\s*\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g)].map((e) => e[1]!);
    if (values.length === 0) continue;
    const name = m[1]!;
    const meta: ConstraintMetadata = {
      tier: 'db',
      ruleKind: 'enum',
      targetSymbol: name,
      normalizedTarget: normalizeFieldToken(name),
      expression: oneLine(`enum ${name}(${values.map((v) => `"${v}"`).join(', ')})`),
      normalized: { enumValues: values },
      origin: 'jooq-enum',
      owner: name,
    };
    raws.push({ meta, line: lineAtOffset(m.index!), endLine: lineAtOffset(semi < 0 ? source.length : semi), column: 0 });
  }
  return raws;
}

export function extractKotlinConstraints(root: SyntaxNode, source: string): KotlinConstraintOutput {
  const raws: RawConstraint[] = [];
  const bindings: RawBinding[] = [];
  const constrained = new Set<string>();
  beanValidation(root, raws, constrained);
  preconditions(root, raws);
  whenBranches(root, raws);
  valiktor(root, source, raws);
  parameterBindings(root, constrained, bindings);
  if (/SQLDataType|\.check\s*\(|\bEnumType\b|\bcreateUniqueKey\b/.test(source)) {
    const starts = [0];
    for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1);
    const lineAtOffset = (offset: number): number => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid]! <= offset) lo = mid;
        else hi = mid - 1;
      }
      return lo + 1;
    };
    raws.push(...jooqConstraints(source, lineAtOffset), ...jooqEnumConstraints(source, lineAtOffset));
  }
  raws.sort((a, b) => a.line - b.line || a.column - b.column);
  return { raws, bindings };
}
