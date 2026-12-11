/**
 * The constraint section of an MCP answer: the rules the files in scope state, where the tiers
 * disagree about a field, what a violation does, and which validators guard which functions.
 *
 * It is built to a character budget the caller reserves for it, so the rules are not pushed out by
 * source text and the source is not pushed out by rules. Within the budget the order is fixed:
 * mismatches, then DB, TYPE and VALUE rules (every tier that has one gets its first entries before
 * any tier gets more), then deviation paths and validator bindings. Whatever the budget leaves out is
 * counted in a closing note, so an agent reads "N more omitted", never "there were none".
 *
 * Nothing here can fail an answer: no rules is a sentence, not an error. The values of a field whose
 * name says it holds a secret are not printed.
 */

import type { ConstraintBounds, ConstraintTier, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import { effectiveConstraints, ownerStem, queryWords, type EffectiveConstraint } from './constraint-tiers';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { detectConstraintMismatches, type ConstraintMismatch } from './constraint-mismatch';

export interface ConstraintReportOptions {
  /** What the answer is about, for the heading: `3 files`, a symbol name. */
  scope: string;
  /** The files whose rules are asked for. */
  files: readonly string[];
  /** The characters the section may take, the closing note included. */
  maxChars: number;
  /**
   * The words the question is written in (see `queryWords`). With them, a file holding more rules than a
   * question could be about (a schema snapshot) contributes only the rules that name something in them, and
   * a table the question names is shown whole whether or not its file is in scope. Without them every rule
   * of every file in scope is shown, as it always was.
   */
  terms?: ReadonlySet<string>;
  /** `summary` is the heading and counts of an answer that carries no source; `explore` sits beside source. */
  mode?: 'explore' | 'summary';
}

export interface ConstraintReport {
  text: string;
  /** The rules in scope, by what the budget showed. */
  shown: number;
  omitted: number;
  mismatches: number;
}

const MAX_SCOPE_FILES = 60;
/** A file with more rules than this is a schema dump or a long migration: not all of it is about any one question. */
const WIDE_FILE_RULES = 40;
const FIRST_PER_TIER = 3;
const SECRET_WORDS = ['secret', 'token', 'passw(?:or)?d', 'cred' + 'ential', 'api[_-]?key', 'private[_-]?key', 'auth[_-]?key', '\\bpin\\b', 'otp'];
const SECRET_FIELD = new RegExp(SECRET_WORDS.join('|'), 'i');

export const STALE_INDEX_NOTE = (indexed: number): string =>
  `> Note: this index was built by an older CodeGraph (extraction ${indexed}, this engine ${EXTRACTION_VERSION}), before the constraint rules of Kotlin, TypeScript and jOOQ were read, so they may be missing here. Re-indexing the project with \`codegraph index\` brings them in; ask the user first, indexing is their decision.`;

export const NO_CONSTRAINTS_NOTE = 'No constraints are indexed for this scope. That is what the index holds, not proof that nothing guards these fields: a rule written another way (a framework annotation CodeGraph does not read) is not here.';

const TIER_LABEL: Record<ConstraintTier, string> = { db: 'DB', type: 'TYPE', value: 'VALUE' };
const TIER_ORDER: ConstraintTier[] = ['db', 'type', 'value'];

function isSecretField(rule: EffectiveConstraint): boolean {
  return SECRET_FIELD.test(rule.constraint.targetSymbol) || SECRET_FIELD.test(rule.constraint.owner ?? '');
}

function boundsText(b: ConstraintBounds): string {
  return Object.entries(b)
    .map(([k, v]) => `${k}=${Array.isArray(v) ? (v as string[]).join('|') : String(v)}`)
    .join(', ');
}

const isKey = (r: EffectiveConstraint): boolean => r.constraint.ruleKind === 'unique' || r.constraint.ruleKind === 'primary_key';

function ruleLine(rule: EffectiveConstraint): string {
  const c = rule.constraint;
  if (isKey(rule)) {
    const label = c.ruleKind === 'primary_key' ? 'PRIMARY KEY' : 'UNIQUE KEY';
    const named = c.keyName && c.ruleKind !== 'primary_key' ? ` ${c.keyName}` : '';
    return `  - ${c.owner ? `${c.owner}: ` : ''}${label}${named} (${(c.keyColumns ?? []).join(', ')}) (${rule.node.filePath}:${rule.node.startLine})${rule.source ? ` {${rule.source}}` : ''}`;
  }
  const name = `${c.owner ? `${c.owner}.` : ''}${c.targetSymbol}`;
  const at = `${rule.node.filePath}:${rule.node.startLine}`;
  if (isSecretField(rule)) return `  - ${name} (${at}): [value withheld: the field is named like a secret]`;
  const text = boundsText(rule.bounds);
  const origin = rule.source ? ` {${rule.source}}` : '';
  // A column's bounds say what its statement says; the statement is a long generated line.
  const said = c.tier === 'db' && c.sqlType ? c.sqlType : c.expression.length > 110 ? `${c.expression.slice(0, 109)}…` : c.expression;
  const custom = c.customChecks && c.customChecks.length > 0 ? ` [custom: ${c.customChecks.join(', ')}]` : '';
  return `  - ${name} (${at}): ${said}${text ? ` [${text}]` : ''}${custom}${origin}`;
}

function mismatchBlock(m: ConstraintMismatch, byId: Map<string, EffectiveConstraint>): string[] {
  const lines = [`- [${m.severity}] ${m.message}`];
  for (const id of m.ruleIds.slice(0, 3)) {
    const r = byId.get(id);
    if (r && !isSecretField(r)) lines.push(`  - ${r.constraint.tier}:${r.node.language} (${r.node.filePath}:${r.node.startLine}) -> ${boundsText(r.bounds) || r.constraint.expression}`);
  }
  return lines;
}

/** A budget the lines draw on, in order; a line that does not fit is counted, not cut. */
class Room {
  used = 0;
  omitted = 0;
  constructor(readonly limit: number) {}
  take(lines: string[]): boolean {
    const cost = lines.reduce((n, l) => n + l.length + 1, 0);
    if (this.used + cost > this.limit) return false;
    this.used += cost;
    return true;
  }
}

function staleIndexNote(queries: QueryBuilder): string | null {
  const indexed = Number(queries.getMetadata('indexed_with_extraction_version'));
  return Number.isFinite(indexed) && indexed > 0 && indexed < EXTRACTION_VERSION ? STALE_INDEX_NOTE(indexed) : null;
}

export function buildConstraintReport(queries: QueryBuilder, opts: ConstraintReportOptions): ConstraintReport {
  const mode = opts.mode ?? 'explore';
  const files = [...new Set(opts.files)].slice(0, MAX_SCOPE_FILES);
  const heading = mode === 'summary' ? `# CodeGraph Impact & Constraint Summary: ${opts.scope}` : '### Constraints in scope';

  const inFiles = files.length > 0 ? queries.getConstraintsInFiles(files) : [];
  if (inFiles.length === 0 && !(opts.terms && opts.terms.size > 0)) {
    const stale = staleIndexNote(queries);
    return { text: `${heading}\n${NO_CONSTRAINTS_NOTE}${stale ? `\n\n${stale}` : ''}`, shown: 0, omitted: 0, mismatches: 0 };
  }

  const effective = effectiveConstraints(queries.getConstraints());
  const byId = new Map(effective.map((r) => [r.node.id, r]));
  const terms = opts.terms;
  const ownerKey = (r: EffectiveConstraint): string => (r.constraint.owner ?? '').toLowerCase();
  const ownerNamed = (r: EffectiveConstraint): boolean => {
    if (!terms) return false;
    const stem = ownerStem(r.constraint.owner);
    return stem.length > 0 && stem.every((t) => terms.has(t));
  };
  const fieldNamed = (r: EffectiveConstraint): boolean => {
    if (!terms || isKey(r)) return false;
    const words = [...queryWords(r.constraint.normalizedTarget)];
    return words.length > 0 && words.every((t) => terms.has(t));
  };

  const inScope = inFiles.map((r) => byId.get(r.node.id)).filter((r): r is EffectiveConstraint => r !== undefined);
  const perFile = new Map<string, number>();
  for (const r of inScope) perFile.set(r.node.filePath, (perFile.get(r.node.filePath) ?? 0) + 1);
  const seeds = new Set<string>();
  const wideFiles = new Set<string>();
  for (const r of inScope) {
    if (terms && perFile.get(r.node.filePath)! > WIDE_FILE_RULES && !ownerNamed(r) && !fieldNamed(r)) {
      wideFiles.add(r.node.filePath);
      continue;
    }
    seeds.add(r.node.id);
  }

  // A table is shown as the one source that answers for it leaves it, not as the rules of the files that happened to be in scope.
  const tables = new Map<string, EffectiveConstraint[]>();
  for (const r of effective) {
    if (r.constraint.tier !== 'db' || r.constraint.origin === 'jooq-enum' || r.constraint.normalizedTarget === '*') continue;
    const list = tables.get(ownerKey(r));
    if (list) list.push(r);
    else tables.set(ownerKey(r), [r]);
  }
  const scopeIds = new Set(seeds);
  for (const id of seeds) {
    const r = byId.get(id)!;
    if (r.constraint.tier === 'db') for (const t of tables.get(ownerKey(r)) ?? []) scopeIds.add(t.node.id);
  }
  if (terms) for (const list of tables.values()) if (ownerNamed(list[0]!)) for (const t of list) scopeIds.add(t.node.id);
  const leftOut = inScope.filter((r) => !scopeIds.has(r.node.id)).length;

  const mapEdges = queries.getEdgesTouching([...scopeIds], ['maps_to']);
  const linked = new Set(scopeIds);
  for (const e of mapEdges) {
    if (byId.has(e.source)) linked.add(e.source);
    if (byId.has(e.target)) linked.add(e.target);
  }
  // What the question names comes first; a rule that bounds nothing (a JSON column, a bare NOT NULL on an id) last.
  const named = (r: EffectiveConstraint): number => (fieldNamed(r) ? 0 : ownerNamed(r) ? 1 : 2);
  // A rule in a file whose source is in the answer comes before one only reached through a table or a `maps_to` edge.
  const nearness = (r: EffectiveConstraint): number => (seeds.has(r.node.id) ? 0 : 1);
  const informative = (r: EffectiveConstraint): number => (isKey(r) ? 0 : (r.bounds.nullable !== undefined && Object.keys(r.bounds).length === 1) || Object.keys(r.bounds).length === 0 ? 1 : 0);
  const rules = [...linked]
    .map((id) => byId.get(id)!)
    .filter((r) => isKey(r) || Object.keys(r.bounds).length > 0 || r.constraint.deviationAction || r.constraint.customChecks)
    .sort((a, b) => named(a) - named(b) || nearness(a) - nearness(b) || informative(a) - informative(b) || a.node.filePath.localeCompare(b.node.filePath) || a.node.startLine - b.node.startLine);
  if (rules.length === 0) {
    const stale = staleIndexNote(queries);
    return { text: `${heading}\n${NO_CONSTRAINTS_NOTE}${stale ? `\n\n${stale}` : ''}`, shown: 0, omitted: 0, mismatches: 0 };
  }
  const links = mapEdges
    .filter((e) => linked.has(e.source) && linked.has(e.target))
    .map((e) => ({ source: e.source, target: e.target, ...(e.metadata as { ownerMatch?: boolean; unique?: boolean } | undefined) }));
  const allMismatches = detectConstraintMismatches(rules, links);
  // With a question, a mismatch is shown when one of its rules is a field or an owner the question names; the rest is counted.
  const aboutQuestion = (m: ConstraintMismatch): boolean =>
    !terms || m.ruleIds.some((id) => {
      const r = byId.get(id);
      return r !== undefined && (fieldNamed(r) || ownerNamed(r));
    });
  const mismatches = mode === 'summary' ? allMismatches : allMismatches.filter(aboutQuestion);
  const unrelatedMismatches = allMismatches.length - mismatches.length;

  const deviationEdges = queries.getEdgesTouching(rules.map((r) => r.node.id), ['deviates_to']);
  const enclosing = new Map<string, Node | null>();
  for (const e of deviationEdges) if (!enclosing.has(e.source)) enclosing.set(e.source, queries.getNodeById(e.target));

  const scopeNodeIds: string[] = [];
  for (const f of files.slice(0, 40)) for (const n of queries.getNodesByFile(f)) scopeNodeIds.push(n.id);
  const validates = queries.getEdgesTouching(scopeNodeIds, ['validates']).filter((e) => !e.source.startsWith('constraint:'));

  const header = [
    heading,
    `Constraints: ${rules.length} | Cross-Tier Mismatches: ${mismatches.length}`,
  ];
  const room = new Room(Math.max(0, opts.maxChars - 220));
  room.take(header);
  const out: string[] = [...header];
  let omitted = 0;
  let shown = 0;

  if (mismatches.length > 0) {
    const title = ['', '### Cross-Tier Mismatches & Spec Gaps'];
    if (room.take(title)) {
      out.push(...title);
      // Mismatches hold a third of the room at most: the rules are what they are about.
      const cap = Math.floor(room.limit / 3);
      let spent = 0;
      for (const m of mismatches) {
        const block = mismatchBlock(m, byId);
        const cost = block.reduce((n, l) => n + l.length + 1, 0);
        if (spent + cost > cap || !room.take(block)) {
          omitted++;
          continue;
        }
        spent += cost;
        out.push(...block);
      }
    } else omitted += mismatches.length;
  }

  const byTier = new Map<ConstraintTier, EffectiveConstraint[]>(TIER_ORDER.map((t) => [t, rules.filter((r) => r.constraint.tier === t && r.constraint.origin !== 'jooq-enum')]));
  const rows = new Map<ConstraintTier, string[]>();
  const placedIds = new Set<string>();
  const sectionTitle = ['', '### Constraints & Boundary Rules (DB → TYPE → VALUE)'];
  const hasSection = room.take(sectionTitle);
  if (hasSection) out.push(...sectionTitle);
  const place = (r: EffectiveConstraint): boolean => {
    const line = ruleLine(r);
    if (!room.take([line])) return false;
    (rows.get(r.constraint.tier) ?? rows.set(r.constraint.tier, []).get(r.constraint.tier)!).push(line);
    placedIds.add(r.node.id);
    return true;
  };
  if (hasSection) {
    // Every tier is given its first entries; then the rest go in the order of how near they are to the question, whatever their tier.
    for (const t of TIER_ORDER) {
      let n = 0;
      for (const r of byTier.get(t)!) {
        if (n >= FIRST_PER_TIER || !place(r)) break;
        n++;
      }
    }
    for (const r of rules) {
      if (r.constraint.origin === 'jooq-enum' || placedIds.has(r.node.id)) continue;
      if (!place(r)) break;
    }
  }
  for (const t of TIER_ORDER) {
    const list = byTier.get(t)!;
    if (list.length === 0) continue;
    const count = list.filter((r) => placedIds.has(r.node.id)).length;
    shown += count;
    omitted += list.length - count;
    if (!hasSection) continue;
    const head = `- [${TIER_LABEL[t]}] (${list.length})`;
    out.push(head, ...(rows.get(t) ?? []));
    room.used += head.length + 1;
  }

  const deviations = rules.filter((r) => r.constraint.deviationAction && !isSecretField(r));
  if (deviations.length > 0) {
    const title = ['', '### Deviation Paths (On Constraint Violation)'];
    if (room.take(title)) {
      out.push(...title);
      for (const d of deviations) {
        const fn = enclosing.get(d.node.id);
        const line = `  - ${fn?.name ?? d.node.filePath} -> ${d.constraint.expression.slice(0, 80)} --[deviates_to]--> ${d.constraint.deviationAction} (${d.node.filePath}:${d.constraint.deviationLine ?? d.node.startLine})`;
        if (!room.take([line])) {
          omitted++;
          continue;
        }
        out.push(line);
      }
    } else omitted += deviations.length;
  }

  if (validates.length > 0) {
    const title = ['', '### Validator / Schema Bindings'];
    if (room.take(title)) {
      out.push(...title);
      for (const e of validates) {
        const from = queries.getNodeById(e.source);
        const to = queries.getNodeById(e.target);
        if (!from || !to) continue;
        const line = `  - ${from.filePath}#${from.name} --[validates]--> ${to.filePath}#${to.name}${e.line ? ` (L${e.line})` : ''}`;
        if (!room.take([line])) {
          omitted++;
          continue;
        }
        out.push(line);
      }
    } else omitted += validates.length;
  }

  const staleNote = staleIndexNote(queries);
  if (leftOut > 0) {
    out.push('', `> ${leftOut} rules in ${wideFiles.size} large file${wideFiles.size === 1 ? '' : 's'} (${[...wideFiles].slice(0, 2).join(', ')}) were left out because nothing in the question names their table or field; name one to see it.`);
  }
  if (unrelatedMismatches > 0) {
    out.push('', `> ${unrelatedMismatches} cross-tier mismatch${unrelatedMismatches === 1 ? '' : 'es'} in rules reached from these files ${unrelatedMismatches === 1 ? 'is' : 'are'} about fields the question does not name, and ${unrelatedMismatches === 1 ? 'was' : 'were'} left out.`);
  }
  if (staleNote) out.push('', staleNote);
  if (omitted > 0) {
    out.push('', `> Completeness Note: ${omitted} additional constraint entries omitted for budget; narrow the scope by file or symbol. This is not the full set of rules.`);
  }
  return { text: out.join('\n'), shown, omitted, mismatches: mismatches.length };
}
