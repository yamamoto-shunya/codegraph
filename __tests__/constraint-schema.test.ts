/**
 * The constraint kinds, their indexes and the v_constraints view: on a fresh
 * database, on one migrated from schema v17, and under a malformed metadata row.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { DatabaseConnection } from '../src/db';
import { CURRENT_SCHEMA_VERSION, getCurrentVersion, runMigrations } from '../src/db/migrations';
import { EDGE_KINDS, NODE_KINDS } from '../src/types';

describe('constraint schema', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-constraint-schema-'));
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1;\n');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const dbPath = (): string => path.join(dir, '.codegraph', 'codegraph.db');
  const objects = (db: DatabaseConnection, type: 'index' | 'view'): string[] =>
    (db.getDb().prepare('SELECT name FROM sqlite_master WHERE type = ? AND name IN (?, ?, ?, ?) ORDER BY name')
      .all(type, 'idx_constraint_tier', 'idx_constraint_target', 'idx_edges_deviates_to', 'v_constraints') as Array<{ name: string }>)
      .map((row) => row.name);

  it('appends the new kinds without reordering the old ones', () => {
    expect(NODE_KINDS.slice(-2)).toEqual(['union', 'constraint']);
    expect(EDGE_KINDS.slice(-5)).toEqual(['navigates', 'constrains', 'validates', 'deviates_to', 'maps_to']);
    for (const kind of NODE_KINDS) expect(kind).toMatch(/^[a-z_]+$/);
    for (const kind of NODE_KINDS) {
      for (const other of NODE_KINDS) if (kind !== other) expect(other.startsWith(`${kind}:`)).toBe(false);
    }
  });

  it('creates the indexes and the view on a fresh database', async () => {
    (await CodeGraph.init(dir, { index: true })).close();
    const db = DatabaseConnection.open(dbPath());
    expect(objects(db, 'index')).toEqual(['idx_constraint_target', 'idx_constraint_tier', 'idx_edges_deviates_to']);
    expect(objects(db, 'view')).toEqual(['v_constraints']);
    expect(getCurrentVersion(db.getDb())).toBe(CURRENT_SCHEMA_VERSION);
    db.close();
  });

  it('migrates a v17 database, and a second run changes nothing', async () => {
    (await CodeGraph.init(dir, { index: true })).close();
    let db = DatabaseConnection.open(dbPath());
    db.getDb().exec(`DROP VIEW v_constraints; DROP TABLE constraint_metadata;
      DROP INDEX idx_edges_deviates_to;
      DELETE FROM schema_versions WHERE version >= 18;
      INSERT OR IGNORE INTO schema_versions(version, applied_at, description) VALUES (17, 0, 'legacy fixture');`);
    expect(objects(db, 'view')).toEqual([]);
    db.close();

    (await CodeGraph.open(dir)).close();
    db = DatabaseConnection.open(dbPath());
    expect(getCurrentVersion(db.getDb())).toBe(CURRENT_SCHEMA_VERSION);
    expect(objects(db, 'index')).toHaveLength(3);
    expect(objects(db, 'view')).toEqual(['v_constraints']);
    db.getDb().exec('DELETE FROM schema_versions WHERE version >= 18');
    runMigrations(db.getDb(), 17);
    expect(objects(db, 'index')).toHaveLength(3);
    db.close();
  });

  it('reads a constraint with its deviation through the view, and survives malformed metadata', async () => {
    (await CodeGraph.init(dir, { index: true })).close();
    const db = DatabaseConnection.open(dbPath());
    const raw = db.getDb();
    const insertNode = raw.prepare(
      `INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at)
       VALUES (?, ?, ?, ?, 'a.ts', 'typescript', 1, 1, 0, 0, 0)`
    );
    insertNode.run('constraint:aaaa', 'constraint', 'code', 'a.ts::code');
    insertNode.run('constraint:bbbb', 'constraint', 'bad', 'a.ts::bad');
    insertNode.run('function:cccc', 'function', 'fail', 'a.ts::fail');
    const insertMeta = raw.prepare('INSERT INTO constraint_metadata (node_id, metadata) VALUES (?, ?)');
    insertMeta.run('constraint:aaaa', JSON.stringify({ tier: 'value', ruleKind: 'length', normalizedTarget: 'code', normalized: { maxLength: 4 } }));
    insertMeta.run('constraint:bbbb', '{not json');
    raw.prepare("INSERT INTO edges (source, target, kind, metadata) VALUES ('constraint:aaaa', 'function:cccc', 'deviates_to', ?)")
      .run(JSON.stringify({ action: 'throw' }));

    const rows = raw.prepare('SELECT id, tier, rule_kind, normalized_target, deviation_target_id, deviation_action FROM v_constraints ORDER BY id').all();
    expect(rows).toEqual([
      { id: 'constraint:aaaa', tier: 'value', rule_kind: 'length', normalized_target: 'code', deviation_target_id: 'function:cccc', deviation_action: 'throw' },
      { id: 'constraint:bbbb', tier: null, rule_kind: null, normalized_target: null, deviation_target_id: null, deviation_action: null },
    ]);
    const plan = raw.prepare("EXPLAIN QUERY PLAN SELECT node_id FROM constraint_metadata WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.normalizedTarget') END = 'code'").all() as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join(' ')).toContain('idx_constraint_target');

    // Deleting the node (a file removed or re-indexed) takes its details with it.
    raw.prepare("DELETE FROM nodes WHERE id = 'constraint:aaaa'").run();
    expect(raw.prepare("SELECT count(*) AS c FROM constraint_metadata WHERE node_id = 'constraint:aaaa'").get()).toEqual({ c: 0 });
    db.close();
  });
});
