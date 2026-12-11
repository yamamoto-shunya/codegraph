/**
 * GraphQL schema definitions, read as the contract between a client and a server: what each field of an
 * `input` type must carry. A field typed `String!` is required, `String` may be left out, `[ID!]!` is a
 * required list; that is the one bound an SDL states about a value, and it is the rule a form's schema and a
 * column's `NOT NULL` are compared with.
 *
 * Like the SQL reader there is no grammar: comments and descriptions are blanked (offsets kept, so a line
 * number stays true), and `input X { ... }` blocks are matched by their braces. One pass over the file, so a
 * schema of several hundred kilobytes costs what its size costs. A field typed with an enum records the type's
 * name and no values: GraphQL spells a value `ACTIVE` where a column holds `active`, and comparing them would
 * report a difference nobody wrote.
 */

import type { ConstraintMetadata, ExtractionResult, Node } from '../../types';
import { generateNodeId } from '../tree-sitter-helpers';
import { attachConstraints, normalizeFieldToken, oneLine, type RawConstraint } from './shared';

/** Comments and descriptions replaced by spaces, newlines kept. */
export function blankGraphqlNoise(source: string): string {
  const out: string[] = [];
  const n = source.length;
  let i = 0;
  const blank = (c: string): string => (c === '\n' ? '\n' : ' ');
  while (i < n) {
    const c = source[i]!;
    if (c === '#') {
      while (i < n && source[i] !== '\n') { out.push(' '); i++; }
    } else if (c === '"' && source.startsWith('"""', i)) {
      out.push('   ');
      i += 3;
      while (i < n && !source.startsWith('"""', i)) {
        if (source[i] === '\\' && source.startsWith('\\"""', i)) { out.push('    '); i += 4; continue; }
        out.push(blank(source[i]!));
        i++;
      }
      if (i < n) { out.push('   '); i += 3; }
    } else if (c === '"') {
      out.push(' ');
      i++;
      while (i < n && source[i] !== '"' && source[i] !== '\n') {
        if (source[i] === '\\') { out.push(' '); i++; }
        out.push(' ');
        i++;
      }
      if (i < n && source[i] === '"') { out.push(' '); i++; }
    } else {
      out.push(c);
      i++;
    }
  }
  return out.join('');
}

const DEFINITION = /\b(input|extend\s+input|type|interface|enum)\s+(\w+)[^{=\n]*?(\{|(?=\n)|$)/gm;

interface InputField {
  name: string;
  type: string;
  offset: number;
  end: number;
}

/** The text of the `{ … }` block opening at `open`, and the offset after it. */
function block(text: string, open: number): { inner: string; start: number; end: number } | null {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return { inner: text.slice(open + 1, i), start: open + 1, end: i + 1 };
  }
  return null;
}

function fieldsOf(inner: string, start: number): InputField[] {
  const fields: InputField[] = [];
  for (const m of inner.matchAll(/(\w+)\s*:\s*(\[[\s\w!\[\]]*\]!?|\w+!?)(?:\s*=\s*[^\n]*)?/g)) {
    fields.push({ name: m[1]!, type: m[2]!.replace(/\s+/g, ''), offset: start + m.index!, end: start + m.index! + m[0].length });
  }
  return fields;
}

export function extractGraphqlConstraints(filePath: string, source: string): ExtractionResult {
  const started = Date.now();
  const result: ExtractionResult = { nodes: [], edges: [], unresolvedReferences: [], errors: [], durationMs: 0 };
  const lines = source.split('\n');
  const fileNode: Node = {
    id: generateNodeId(filePath, 'file', filePath, 1),
    kind: 'file',
    name: filePath.split('/').pop() || filePath,
    qualifiedName: filePath,
    filePath,
    language: 'graphql',
    startLine: 1,
    endLine: lines.length,
    startColumn: 0,
    endColumn: lines[lines.length - 1]?.length ?? 0,
    updatedAt: Date.now(),
  };
  result.nodes.push(fileNode);

  const text = blankGraphqlNoise(source);
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  const lineAt = (offset: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  const inputs: Array<{ name: string; fields: InputField[] }> = [];
  DEFINITION.lastIndex = 0;
  for (let m = DEFINITION.exec(text); m; m = DEFINITION.exec(text)) {
    const kind = m[1]!.replace(/\s+/g, ' ');
    const name = m[2]!;
    if (m[3] !== '{') continue;
    const open = m.index + m[0].length - 1;
    const body = block(text, open);
    if (!body) continue;
    if (kind === 'input' || kind === 'extend input') inputs.push({ name, fields: fieldsOf(body.inner, body.start) });
    DEFINITION.lastIndex = body.end;
  }

  const raws: RawConstraint[] = [];
  for (const input of inputs) {
    for (const f of input.fields) {
      const required = f.type.endsWith('!');
      const meta: ConstraintMetadata = {
        tier: 'type',
        ruleKind: 'nullable',
        targetSymbol: f.name,
        normalizedTarget: normalizeFieldToken(f.name),
        expression: oneLine(`${input.name}.${f.name}: ${f.type}`),
        normalized: required ? { required: true, nullable: false } : { nullable: true },
        origin: 'graphql',
        owner: input.name,
        valueType: f.type,
      };
      raws.push({ meta, line: lineAt(f.offset), endLine: lineAt(Math.max(f.offset, f.end - 1)), column: 0 });
    }
  }
  attachConstraints(result, filePath, 'graphql', source, raws);
  result.durationMs = Date.now() - started;
  return result;
}
