/**
 * Where two tiers disagree about one field, and where the DB bounds a field no other tier guards.
 *
 * Read from the rules and the `maps_to` edges that tie them, at query time, so a sync that changes one
 * rule changes the report with no state of its own to keep true. The MCP output and the viewer render
 * this; neither derives it again.
 *
 *  - ERROR: both tiers bound the field and the bounds differ (`maxLength` 40 in the form, 20 in the
 *    column), or one tier admits values the other's enumeration does not.
 *  - WARNING: the DB bounds the length of a field that other tiers state rules for, and none of them
 *    bounds the length. A field with no counterpart is not reported: a table's own columns are not a gap.
 *
 * A column typed from a jOOQ enum is compared by its values, never by the `VARCHAR(n)` the enum is
 * stored as: that width is the storage, not a rule anyone wrote.
 */

import type { ConstraintBounds } from '../types';
import type { EffectiveConstraint } from './constraint-tiers';

export type MismatchSeverity = 'ERROR' | 'WARNING';

export interface ConstraintMismatch {
  severity: MismatchSeverity;
  field: string;
  kind: 'bound' | 'enum' | 'guard-missing';
  message: string;
  /** The rules the message is about: the DB rule first when there is one. */
  ruleIds: string[];
}

export interface ConstraintLink {
  source: string;
  target: string;
  /** `maps_to` metadata: the owners read the same, or the field has one rule on each side. */
  ownerMatch?: boolean;
  unique?: boolean;
}

const NUMERIC_BOUNDS = ['minLength', 'maxLength', 'min', 'max'] as const;

const isEnumColumn = (e: EffectiveConstraint): boolean => (e.bounds.enumValues?.length ?? 0) > 0;
const valuesOf = (b: ConstraintBounds): string[] | undefined => b.enumValues ?? b.allowedValues;
const where = (e: EffectiveConstraint): string => `${e.constraint.owner ? `${e.constraint.owner}.` : ''}${e.constraint.targetSymbol} (${e.node.filePath}:${e.node.startLine})`;

export function detectConstraintMismatches(rules: EffectiveConstraint[], links: ConstraintLink[]): ConstraintMismatch[] {
  const byId = new Map(rules.map((r) => [r.node.id, r]));
  const out: ConstraintMismatch[] = [];
  const mapped = new Map<string, EffectiveConstraint[]>();
  const seen = new Set<string>();

  // A field joined to every table that has a column of that name says nothing about any of them.
  for (const link of links) {
    if (!link.ownerMatch && !link.unique) continue;
    const a = byId.get(link.source);
    const b = byId.get(link.target);
    if (!a || !b) continue;
    (mapped.get(a.node.id) ?? mapped.set(a.node.id, []).get(a.node.id)!).push(b);
    (mapped.get(b.node.id) ?? mapped.set(b.node.id, []).get(b.node.id)!).push(a);
    const field = a.constraint.normalizedTarget;
    const report = (m: ConstraintMismatch): void => {
      const key = `${m.kind}|${m.ruleIds.join('|')}|${m.message}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(m);
    };

    const skipLength = isEnumColumn(a) || isEnumColumn(b);
    for (const bound of NUMERIC_BOUNDS) {
      if (skipLength && (bound === 'maxLength' || bound === 'minLength')) continue;
      const x = a.bounds[bound];
      const y = b.bounds[bound];
      if (x === undefined || y === undefined || x === y) continue;
      report({
        severity: 'ERROR',
        field,
        kind: 'bound',
        message: `${bound} differs for \`${field}\`: ${x} at ${where(a)}, ${y} at ${where(b)}`,
        ruleIds: [a.node.id, b.node.id],
      });
    }

    const va = valuesOf(a.bounds);
    const vb = valuesOf(b.bounds);
    if (va && vb) {
      const onlyA = va.filter((v) => !vb.includes(v));
      const onlyB = vb.filter((v) => !va.includes(v));
      if (onlyA.length > 0 || onlyB.length > 0) {
        // The side that is not the DB admitting a value the DB refuses is the failure; the reverse is a value nothing offers.
        const dbSide = a.constraint.tier === 'db' ? a : b.constraint.tier === 'db' ? b : undefined;
        const refused = dbSide ? (dbSide === a ? onlyB : onlyA) : [];
        report({
          severity: refused.length > 0 || !dbSide ? 'ERROR' : 'WARNING',
          field,
          kind: 'enum',
          message: `allowed values differ for \`${field}\`: only at ${where(a)}: [${onlyA.join(', ')}]; only at ${where(b)}: [${onlyB.join(', ')}]`,
          ruleIds: [a.node.id, b.node.id],
        });
      }
    }
  }

  for (const [id, counterparts] of mapped) {
    const db = byId.get(id)!;
    if (db.constraint.tier !== 'db' || db.bounds.maxLength === undefined || isEnumColumn(db)) continue;
    const others = counterparts.filter((c) => c.constraint.tier !== 'db' && !isEnumColumn(c));
    if (others.length === 0 || others.some((c) => c.bounds.maxLength !== undefined)) continue;
    out.push({
      severity: 'WARNING',
      field: db.constraint.normalizedTarget,
      kind: 'guard-missing',
      message: `\`${db.constraint.normalizedTarget}\` holds at most ${db.bounds.maxLength} characters at ${where(db)}, and no rule in ${[...new Set(others.map((o) => o.constraint.tier))].join('/')} bounds its length`,
      ruleIds: [db.node.id, ...others.map((o) => o.node.id)],
    });
  }
  return out.sort((x, y) => (x.severity === y.severity ? x.field.localeCompare(y.field) : x.severity === 'ERROR' ? -1 : 1));
}
