/**
 * The cross-layer join for constraints: a rule on a field in one tier is tied to the rules on the same
 * field in another (a form's `maxLength`, the API's request class, the table's column) with a `maps_to`
 * edge, though no import or call joins the files.
 *
 * Identity is the field's `normalizedTarget` (`invoiceCode`, `invoice_code` and `InvoiceCode` are
 * `invoice_code`). A bare name is not enough: `status` or `id` is on half the tables, so a generic name
 * only joins a field of an owner that reads the same (`InvoiceRequest` ~ `invoices`), and no rule
 * joins more than {@link MAX_MAPS_PER_RULE} others, the closest owners first. The DB tier is the one
 * `effectiveConstraints` settles (jOOQ, else the snapshot, else the folded migrations).
 *
 * Edges are synthesized (`synthesizedBy: 'constraint-tier'`), so every refresh replaces them whole and a
 * sync keeps them true to the rules as the files now state them.
 */

import type { Edge } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';
import { effectiveConstraints, ownerStem, type EffectiveConstraint } from '../graph/constraint-tiers';

export { ownerStem };


export const MAX_MAPS_PER_RULE = 6;
const MAX_GROUP_SIDE = 12;

const GENERIC_FIELDS = new Set([
  'id', 'uid', 'name', 'status', 'type', 'kind', 'code', 'key', 'value', 'version', 'description', 'title', 'label',
  'created_at', 'updated_at', 'deleted_at', 'created_by', 'updated_by', 'tenant_uid', 'tenant_id', 'user_id', 'email',
]);

function closeOwners(a: string | undefined, b: string | undefined): boolean {
  const x = ownerStem(a);
  const y = ownerStem(b);
  if (x.length === 0 || y.length === 0) return false;
  return x.every((t) => y.includes(t)) || y.every((t) => x.includes(t));
}

/**
 * Owners that share a word, for a field named by three words or more (`segment_identification_keys`): a name that
 * long is not another table's field by chance, so a form's `segmentStructure` and the model's `SegmentKeys` are about the same one.
 */
function relatedOwners(field: string, a: string | undefined, b: string | undefined): boolean {
  if (field.split('_').length < 3) return false;
  const x = ownerStem(a);
  return ownerStem(b).some((t) => x.includes(t));
}

const TIER_ORDER = { value: 0, type: 1, db: 2 } as const;

function crossesTiers(a: EffectiveConstraint, b: EffectiveConstraint): boolean {
  if (a.constraint.tier !== b.constraint.tier) return true;
  return a.node.language !== b.node.language;
}

/** Whether the rule says anything a field could be compared on. */
function isRule(e: EffectiveConstraint): boolean {
  const c = e.constraint;
  if (c.normalizedTarget === '*') return false;
  return Object.keys(e.bounds).length > 0;
}

export function constraintTierEdges(entries: ReturnType<QueryBuilder['getConstraints']>): Edge[] {
  const rules = effectiveConstraints(entries).filter(isRule);
  const known = new Set(rules.filter((r) => !r.constraint.valueObject).map((r) => r.constraint.normalizedTarget));
  // `segment_name_ja`, the rule on a wrapper class, is the field `name_ja` of the segment it is a part of.
  const identityOf = (r: EffectiveConstraint): string => {
    if (!r.constraint.valueObject) return r.constraint.normalizedTarget;
    const words = r.constraint.normalizedTarget.split('_');
    for (let i = 1; i < words.length; i++) {
      const suffix = words.slice(i).join('_');
      if (known.has(suffix)) return suffix;
    }
    return r.constraint.normalizedTarget;
  };
  const viaSuffix = (r: EffectiveConstraint): boolean => Boolean(r.constraint.valueObject) && identityOf(r) !== r.constraint.normalizedTarget;
  const groups = new Map<string, EffectiveConstraint[]>();
  for (const r of rules) {
    const key = identityOf(r);
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }

  const perRule = new Map<string, number>();
  const edges: Edge[] = [];
  for (const [field, group] of groups) {
    if (group.length < 2) continue;
    const generic = GENERIC_FIELDS.has(field);
    const sides = new Map<string, number>();
    // A form rule and a model rule are two sides although both are `value`: the language tells them apart.
    for (const r of group) {
      const side = `${r.constraint.tier}:${r.node.language}`;
      sides.set(side, (sides.get(side) ?? 0) + 1);
    }
    const unique = sides.size === 2 && [...sides.values()].every((n) => n === 1);
    const small = !generic && [...sides.values()].every((n) => n <= MAX_GROUP_SIDE);

    const pairs: Array<{ a: EffectiveConstraint; b: EffectiveConstraint; close: boolean }> = [];
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i]!;
        const b = group[j]!;
        if (!crossesTiers(a, b)) continue;
        const close = closeOwners(a.constraint.owner, b.constraint.owner) || relatedOwners(field, a.constraint.owner, b.constraint.owner);
        // A wrapper's rule joins by suffix only when the owners are close; a wrapper that is named exactly as the field is that field.
        const wrapper = viaSuffix(a) || viaSuffix(b);
        if (close || (small && !wrapper)) pairs.push({ a, b, close });
      }
    }
    pairs.sort((p, q) => Number(q.close) - Number(p.close) || (p.a.node.id + p.b.node.id < q.a.node.id + q.b.node.id ? -1 : 1));

    for (const { a, b, close } of pairs) {
      if ((perRule.get(a.node.id) ?? 0) >= MAX_MAPS_PER_RULE || (perRule.get(b.node.id) ?? 0) >= MAX_MAPS_PER_RULE) continue;
      const ta = TIER_ORDER[a.constraint.tier];
      const tb = TIER_ORDER[b.constraint.tier];
      const [from, to] = ta < tb || (ta === tb && a.node.id < b.node.id) ? [a, b] : [b, a];
      perRule.set(a.node.id, (perRule.get(a.node.id) ?? 0) + 1);
      perRule.set(b.node.id, (perRule.get(b.node.id) ?? 0) + 1);
      edges.push({
        source: from.node.id,
        target: to.node.id,
        kind: 'maps_to',
        line: from.node.startLine,
        provenance: 'heuristic',
        metadata: {
          synthesizedBy: 'constraint-tier',
          field,
          via: `${from.constraint.tier}→${to.constraint.tier}`,
          ownerMatch: close,
          unique,
          registeredAt: `${to.node.filePath}:${to.node.startLine}`,
        },
      });
    }
  }
  return edges;
}

export async function constraintTierPass(queries: QueryBuilder, _ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const entries = queries.getConstraints();
  await onYield();
  if (entries.length === 0) return [];
  const edges = constraintTierEdges(entries);
  await onYield();
  return edges;
}
