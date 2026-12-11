/**
 * Which rules answer for the DB tier: the one derivation the cross-tier synthesizer and the MCP output
 * both read, so they cannot disagree about what a table holds.
 *
 * A table's columns are written down up to three times: by the jOOQ classes generated from the schema,
 * by a schema snapshot (`schema-snapshot.sql`, a dump), and by every migration that built it. Only one
 * is the table as it is now.
 *
 *  1. jOOQ answers for every table it declares. It is generated from the schema, so it is the schema
 *     as the code sees it, and it is the name the Kotlin code links to.
 *  2. For a table jOOQ does not declare, a snapshot file answers when the project keeps one.
 *  3. Otherwise the migrations are folded in version order: a column a later statement drops, renames
 *     or restates is what the last statement leaves, and a dropped or renamed table takes its columns
 *     with it.
 *
 * The rules of the other tiers pass through untouched.
 */

import type { ConstraintBounds, ConstraintMetadata, Node } from '../types';
import { ownerStem, queryWords } from '../extraction/constraints/shared';

export { ownerStem, queryWords };

export interface ConstraintEntry {
  node: Node;
  constraint: ConstraintMetadata;
}

export type DbSource = 'jooq' | 'snapshot' | 'migrations';

export interface EffectiveConstraint extends ConstraintEntry {
  /** The bounds to compare: a jOOQ enum column carries the literals of its enum class. */
  bounds: ConstraintBounds;
  /** DB tier only: which of the three sources this row was read from. */
  source?: DbSource;
}

const SNAPSHOT_FILE = /(?:snapshot|schema|structure|dump)[^/]*\.sql$/i;
const MIGRATION_DIR = /migrat/i;

export function isSnapshotFile(filePath: string): boolean {
  return SNAPSHOT_FILE.test(filePath) && !MIGRATION_DIR.test(filePath);
}

/** Numbers inside a path compare as numbers, so `V10__x.sql` follows `V9__x.sql`. */
export function naturalCompare(a: string, b: string): number {
  const pa = a.match(/\d+|\D+/g) ?? [];
  const pb = b.match(/\d+|\D+/g) ?? [];
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i]!;
    const y = pb[i]!;
    if (x === y) continue;
    const nx = /^\d/.test(x);
    const ny = /^\d/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
      continue;
    }
    return x < y ? -1 : 1;
  }
  return pa.length - pb.length;
}

const tableKey = (name: string): string => name.toLowerCase();
const columnKey = (name: string): string => name.toLowerCase();

interface TableState {
  name: string;
  columns: Map<string, ConstraintEntry>;
  checks: Map<string, ConstraintEntry>;
  keys: Map<string, ConstraintEntry>;
}

/** The table as the statements leave it, in the order given. */
function foldStatements(entries: ConstraintEntry[]): Map<string, TableState> {
  const tables = new Map<string, TableState>();
  const createdIn = new Map<string, string>();
  const table = (name: string): TableState => {
    const key = tableKey(name);
    let t = tables.get(key);
    if (!t) tables.set(key, (t = { name, columns: new Map(), checks: new Map(), keys: new Map() }));
    return t;
  };
  for (const entry of entries) {
    const c = entry.constraint;
    const owner = c.owner;
    if (!owner) continue;
    switch (c.statement) {
      case 'CREATE TABLE': {
        // Every column of one CREATE reaches here in turn; a CREATE from another file starts the table over.
        const key = tableKey(owner);
        if (createdIn.get(key) !== entry.node.filePath) {
          tables.delete(key);
          createdIn.set(key, entry.node.filePath);
        }
        table(owner).columns.set(columnKey(c.targetSymbol), entry);
        break;
      }
      case 'ALTER TABLE ADD':
      case 'ALTER TABLE MODIFY':
        table(owner).columns.set(columnKey(c.targetSymbol), entry);
        break;
      case 'ALTER TABLE CHANGE': {
        const t = table(owner);
        if (c.renamedFrom) dropColumn(t, c.renamedFrom);
        t.columns.set(columnKey(c.targetSymbol), entry);
        break;
      }
      case 'ALTER TABLE RENAME COLUMN': {
        const t = table(owner);
        const old = c.renamedFrom ? t.columns.get(columnKey(c.renamedFrom)) : undefined;
        if (c.renamedFrom) dropColumn(t, c.renamedFrom);
        t.columns.set(
          columnKey(c.targetSymbol),
          old ? { node: entry.node, constraint: { ...c, normalized: old.constraint.normalized, sqlType: old.constraint.sqlType, ruleKind: old.constraint.ruleKind } } : entry
        );
        break;
      }
      case 'ALTER TABLE DROP COLUMN':
        dropColumn(table(owner), c.targetSymbol);
        break;
      case 'CREATE TABLE KEY':
      case 'ALTER TABLE ADD KEY':
      case 'CREATE INDEX':
        table(owner).keys.set(keyId(c), entry);
        break;
      case 'ALTER TABLE DROP KEY':
      case 'DROP INDEX':
        if (c.keyName) table(owner).keys.delete(c.keyName.toLowerCase());
        break;
      case 'DROP TABLE':
        tables.delete(tableKey(owner));
        createdIn.delete(tableKey(owner));
        break;
      case 'RENAME TABLE': {
        const from = c.renamedFrom ? tables.get(tableKey(c.renamedFrom)) : undefined;
        if (from && c.renamedFrom) {
          tables.delete(tableKey(c.renamedFrom));
          createdIn.delete(tableKey(c.renamedFrom));
          from.name = owner;
          tables.set(tableKey(owner), from);
        }
        break;
      }
      default:
        if (c.statement && /CHECK$/.test(c.statement)) {
          table(owner).checks.set(`${columnKey(c.targetSymbol)}#${c.expression}`, entry);
        }
    }
  }
  return tables;
}

const keyId = (c: ConstraintMetadata): string => (c.keyName ?? c.targetSymbol).toLowerCase();

function dropColumn(t: TableState, column: string): void {
  const key = columnKey(column);
  t.columns.delete(key);
  for (const [id, k] of [...t.keys]) if (k.constraint.keyColumns?.some((x) => columnKey(x) === key)) t.keys.delete(id);
  for (const k of [...t.checks.keys()]) if (k.startsWith(`${key}#`)) t.checks.delete(k);
}

/** Every rule that stands for the DB tier, and the rules of the other tiers as they were. */
export function effectiveConstraints(entries: ConstraintEntry[]): EffectiveConstraint[] {
  const out: EffectiveConstraint[] = [];
  const enumValues = new Map<string, string[]>();
  const jooq: ConstraintEntry[] = [];
  const ddl: ConstraintEntry[] = [];
  // A method the project added to its schema library carries its pattern; the chains that call it take it here.
  const methodPatterns = new Map<string, string>();
  for (const e of entries) {
    if (e.constraint.origin === 'yup-method' && e.constraint.normalized.pattern !== undefined) methodPatterns.set(e.constraint.targetSymbol, e.constraint.normalized.pattern);
  }
  for (const e of entries) {
    const origin = e.constraint.origin;
    if (origin === 'yup-method') continue;
    if (e.constraint.tier !== 'db') {
      const pattern = e.constraint.customMethods?.map((m) => methodPatterns.get(m)).find((p) => p !== undefined);
      out.push({ ...e, bounds: pattern !== undefined && e.constraint.normalized.pattern === undefined ? { ...e.constraint.normalized, pattern } : e.constraint.normalized });
    } else if (origin === 'jooq-enum') enumValues.set(e.constraint.targetSymbol, e.constraint.normalized.enumValues ?? []);
    else if (origin === 'jooq') jooq.push(e);
    else if (origin === 'ddl') ddl.push(e);
  }

  const declaredByJooq = new Set<string>();
  for (const e of jooq) {
    if (e.constraint.owner) declaredByJooq.add(tableKey(e.constraint.owner));
    const literals = e.constraint.enumType ? enumValues.get(e.constraint.enumType) : undefined;
    const bounds = literals && literals.length > 0 ? { ...e.constraint.normalized, enumValues: literals } : e.constraint.normalized;
    out.push({ ...e, bounds, source: 'jooq' });
  }

  const byPath = (a: ConstraintEntry, b: ConstraintEntry): number =>
    naturalCompare(a.node.filePath, b.node.filePath) || a.node.startLine - b.node.startLine || (a.node.id < b.node.id ? -1 : 1);
  const snapshots = ddl.filter((e) => isSnapshotFile(e.node.filePath));
  const fromSnapshot = snapshots.length > 0;
  const folded = foldStatements((fromSnapshot ? snapshots : ddl).sort(byPath));
  for (const [key, state] of folded) {
    if (declaredByJooq.has(key)) continue;
    for (const found of [...state.columns.values(), ...state.checks.values(), ...state.keys.values()]) {
      const e = found.constraint.owner === state.name ? found : { ...found, constraint: { ...found.constraint, owner: state.name } };
      out.push({ ...e, bounds: e.constraint.normalized, source: fromSnapshot ? 'snapshot' : 'migrations' });
    }
  }
  return out;
}
