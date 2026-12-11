/**
 * What every constraint extractor shares: the field-name identity that joins a
 * rule across layers, the constraint node itself, and the lookups that tie a
 * rule to the symbols the ordinary extractor already made for the file.
 *
 * Constraints are read in a second pass over a file the ordinary extractor has
 * finished, so a rule can name the function that holds it and the field it
 * bounds without a second symbol table.
 */

import type { ConstraintMetadata, Edge, ExtractionResult, Language, Node, NodeKind } from '../../types';
import { generateNodeId } from '../tree-sitter-helpers';

/** The most characters of a rule's source text a constraint keeps. */
export const MAX_EXPRESSION_CHARS = 200;

/**
 * `invoices.invoice_code`, `InvoiceRequest.invoiceCode` and `invoice-code` are one
 * field: the last dotted segment, quotes removed, camelCase split, lower snake.
 */
export function normalizeFieldToken(token: string): string {
  const last = token.replace(/[`"'\[\]]/g, '').split('.').pop() ?? '';
  return last
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

/** One line of source text, whitespace collapsed and cut at {@link MAX_EXPRESSION_CHARS}. */
export function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_EXPRESSION_CHARS ? `${flat.slice(0, MAX_EXPRESSION_CHARS - 1)}…` : flat;
}

const OWNER_NOISE = new Set([
  'request', 'response', 'dto', 'schema', 'form', 'input', 'payload', 'entity', 'record', 'table', 'row', 'model',
  'params', 'props', 'data', 'type', 'command', 'query', 'validator', 'req', 'res', 'create', 'update', 'new', 'body',
]);

function singular(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

const rawWords = (text: string): string[] =>
  text
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** The words of an owner's name that say what it is about: `InvoiceRequest` and `invoices` both give `invoice`. */
export function ownerStem(owner: string | undefined): string[] {
  return owner ? rawWords(owner).filter((t) => !OWNER_NOISE.has(t)).map(singular) : [];
}

/** The words a question is written in, in the form {@link ownerStem} gives an owner's, to ask whether it names a table. */
export function queryWords(text: string): Set<string> {
  return new Set(rawWords(text).map(singular));
}


/** A rule an extractor read, before it is a node. Lines are 1-based. */
export interface RawConstraint {
  meta: ConstraintMetadata;
  line: number;
  endLine: number;
  column: number;
  /** The symbol the rule bounds, when the file has one by that name (a property, a field, a parameter). */
  targetName?: string;
  /** Where a violation goes. */
  deviation?: { action: string; line: number };
}

/** A validator the file wires to a function: `Schema.parse(x)` inside `submit`. */
export interface RawBinding {
  /** The schema or validator function, by name. */
  validator: string;
  /** The line of the call, in the function it guards. */
  line: number;
}

const FUNCTION_KINDS: ReadonlySet<NodeKind> = new Set(['function', 'method', 'component']);
const TARGET_KINDS: ReadonlySet<NodeKind> = new Set(['property', 'field', 'variable', 'constant', 'parameter', 'type_alias']);
const OWNER_KINDS: ReadonlySet<NodeKind> = new Set(['variable', 'constant', 'class', 'interface', 'type_alias', 'struct']);

/** The innermost function-like node holding each line of a file; painted once, read in O(1). */
export class EnclosingFunctions {
  private readonly byLine: Int32Array;
  private readonly fns: Node[];

  constructor(nodes: readonly Node[], lineCount: number) {
    this.fns = nodes.filter((n) => FUNCTION_KINDS.has(n.kind));
    this.byLine = new Int32Array(lineCount + 2).fill(-1);
    // Widest first, so the narrowest paints last and wins its lines.
    const order = this.fns.map((_, i) => i).sort((a, b) => {
      const fa = this.fns[a]!;
      const fb = this.fns[b]!;
      return (fb.endLine - fb.startLine) - (fa.endLine - fa.startLine);
    });
    for (const i of order) {
      const fn = this.fns[i]!;
      const end = Math.min(fn.endLine, lineCount + 1);
      for (let line = Math.max(fn.startLine, 0); line <= end; line++) this.byLine[line] = i;
    }
  }

  at(line: number): Node | undefined {
    const i = line >= 0 && line < this.byLine.length ? this.byLine[line]! : -1;
    return i < 0 ? undefined : this.fns[i];
  }
}

/** Turns raw rules into constraint nodes and the edges that tie them to the file's symbols. */
export function attachConstraints(
  result: ExtractionResult,
  filePath: string,
  language: Language,
  source: string,
  raws: readonly RawConstraint[],
  bindings: readonly RawBinding[] = []
): void {
  if (raws.length === 0 && bindings.length === 0) return;
  const lineCount = source.split('\n').length;
  let fileNode = result.nodes.find((n) => n.kind === 'file');
  if (!fileNode) {
    fileNode = {
      id: generateNodeId(filePath, 'file', filePath, 1),
      kind: 'file',
      name: filePath.split('/').pop() || filePath,
      qualifiedName: filePath,
      filePath,
      language,
      startLine: 1,
      endLine: lineCount,
      startColumn: 0,
      endColumn: 0,
      updatedAt: Date.now(),
    };
    result.nodes.push(fileNode);
  }
  const enclosing = new EnclosingFunctions(result.nodes, lineCount);

  const targetsByName = new Map<string, Node[]>();
  for (const n of result.nodes) {
    if (!TARGET_KINDS.has(n.kind)) continue;
    const list = targetsByName.get(n.name);
    if (list) list.push(n);
    else targetsByName.set(n.name, [n]);
  }
  const targetFor = (raw: RawConstraint): Node | undefined => {
    const candidates = raw.targetName ? targetsByName.get(raw.targetName) : undefined;
    if (!candidates) return undefined;
    // The declaration at or nearest above the rule: a Kotlin property under its annotation, a field under its tag.
    let best: Node | undefined;
    for (const c of candidates) {
      if (c.startLine <= raw.endLine + 1 && c.endLine >= raw.line - 1) return c;
      if (c.startLine <= raw.line && (!best || c.startLine > best.startLine)) best = c;
    }
    return undefined;
  };

  const owners = new Map<string, Node>();
  // By identity, not spelling: a generated jOOQ class `AccountConversionRules` holds the rules of `account_conversion_rules`.
  for (const n of result.nodes) {
    const key = normalizeFieldToken(n.name);
    if (OWNER_KINDS.has(n.kind) && !owners.has(key)) owners.set(key, n);
  }

  const now = Date.now();
  const seen = new Set<string>();
  for (const raw of raws) {
    const meta = raw.meta;
    const id = generateNodeId(filePath, 'constraint', `${meta.targetSymbol}:${meta.origin}:${meta.ruleKind}:${raw.column}`, raw.line);
    if (seen.has(id)) continue;
    seen.add(id);
    result.nodes.push({
      id,
      kind: 'constraint',
      name: meta.targetSymbol,
      qualifiedName: `${filePath}::constraint:${meta.owner ? `${meta.owner}.` : ''}${meta.targetSymbol}:${meta.ruleKind}@${raw.line}`,
      filePath,
      language,
      startLine: raw.line,
      endLine: raw.endLine,
      startColumn: raw.column,
      endColumn: 0,
      signature: meta.expression,
      updatedAt: now,
      constraint: meta,
    });
    const provenance = 'tree-sitter' as const;
    result.edges.push({ source: fileNode.id, target: id, kind: 'contains', provenance });
    const holder = enclosing.at(raw.line);
    // The symbol it bounds; failing that the schema or class that holds the field, the function around the rule, or the file.
    const target = targetFor(raw) ?? (meta.owner ? owners.get(normalizeFieldToken(meta.owner)) : undefined) ?? holder ?? fileNode;
    result.edges.push({ source: id, target: target.id, kind: 'constrains', line: raw.line, provenance });
    if (raw.deviation) {
      const where = enclosing.at(raw.deviation.line) ?? holder;
      if (where) {
        result.edges.push({
          source: id,
          target: where.id,
          kind: 'deviates_to',
          line: raw.deviation.line,
          metadata: { action: raw.deviation.action },
          provenance,
        });
      }
    }
  }

  const named = new Map<string, Node>();
  for (const n of result.nodes) {
    if (n.kind === 'variable' || n.kind === 'constant' || n.kind === 'function' || n.kind === 'class' || n.kind === 'interface') {
      if (!named.has(n.name)) named.set(n.name, n);
    }
  }
  const bound = new Set<string>();
  for (const b of bindings) {
    const validator = named.get(b.validator);
    const guarded = enclosing.at(b.line);
    if (!validator || !guarded || validator.id === guarded.id) continue;
    const key = `${validator.id}>${guarded.id}`;
    if (bound.has(key)) continue;
    bound.add(key);
    result.edges.push({ source: validator.id, target: guarded.id, kind: 'validates', line: b.line, provenance: 'tree-sitter' } satisfies Edge);
  }
}
