/**
 * What the constraint section is about: the tables and fields a question names, not every rule of every
 * file the answer happened to show. A schema dump does not flood it, a table is shown whole with its
 * keys, Valiktor rules are read, and an index built before constraints were read says so.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { queryWords } from '../src/graph/constraint-tiers';
import { EXTRACTION_VERSION } from '../src/extraction/extraction-version';

const text = (r: { content: Array<{ text: string }> }): string => r.content[0]!.text;

const SNAPSHOT =
  Array.from({ length: 60 }, (_, i) => `CREATE TABLE \`t${String(i).padStart(2, '0')}_things\` (\n  \`id\` bigint NOT NULL,\n  \`label\` varchar(${20 + i}) NOT NULL,\n  PRIMARY KEY (\`id\`)\n);\n`).join('') +
  'CREATE TABLE `segments` (\n  `id` bigint NOT NULL,\n  `abbreviation` varchar(20) NOT NULL,\n  `description` varchar(200) DEFAULT NULL,\n  PRIMARY KEY (`id`)\n);\n';

const SEGMENT = `package app

import org.valiktor.functions.hasSize

data class Segment(val description: String?, val abbreviation: String) {
    init {
        validateAndThrowException(this) {
            validate(Segment::description).hasSize(0, DESCRIPTION_MAX_LENGTH)
        }
    }

    companion object {
        const val DESCRIPTION_MAX_LENGTH = 200
    }
}
`;

describe('constraint section scope', () => {
  let dir: string;
  let cg: CodeGraph;
  let handler: ToolHandler;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-constraint-scope-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"t","private":true}\n');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'Segment.kt'), SEGMENT);
    fs.mkdirSync(path.join(dir, 'db', 'migration'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'db', 'schema-snapshot.sql'), SNAPSHOT);
    fs.writeFileSync(path.join(dir, 'db', 'migration', 'V51.11.0__segment_keys.sql'), 'ALTER TABLE segments ADD CONSTRAINT UNIQUE KEY tenant_uid_code_index (tenant_uid, abbreviation);\n');
    cg = await CodeGraph.init(dir, { index: true });
    handler = new ToolHandler(cg);
  });

  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const ask = async (query: string, extra: Record<string, unknown> = {}): Promise<string> => {
    const r = await handler.execute('codegraph_explore', { query, includeConstraints: true, ...extra });
    expect(r.isError).toBeFalsy();
    return text(r);
  };

  it('shows the table a question names from a schema dump, and not the first tables of the dump', async () => {
    const out = await ask('segments description abbreviation', { summaryOnly: true });
    expect(out).toMatch(/segments\.description[^\n]*VARCHAR\(200\)/);
    expect(out).toMatch(/segments\.abbreviation[^\n]*VARCHAR\(20\)/);
    expect(out).not.toContain('t00_things');
    expect(out).not.toContain('t01_things');
  });

  it('counts what it left out of a large file that is in scope', () => {
    const report = cg.getConstraintReport({ scope: 'x', files: ['db/schema-snapshot.sql'], maxChars: 6000, terms: queryWords('segments description') });
    expect(report.text).toMatch(/\d+ rules in 1 large file \(db\/schema-snapshot\.sql\)/);
    expect(report.text).toContain('segments.description');
    expect(report.text).not.toContain('t00_things');
  });

  it('shows every rule of a file in scope when no terms are given', () => {
    const report = cg.getConstraintReport({ scope: 'x', files: ['db/schema-snapshot.sql'], maxChars: 60000 });
    expect(report.text).toContain('t00_things');
  });

  it('shows a key of the table, with its columns, and not as a field to compare', async () => {
    const out = await ask('segments abbreviation', { summaryOnly: true });
    expect(out).toContain('PRIMARY KEY (id)');
    expect(out).not.toMatch(/\[ERROR\][^\n]*tenant_uid/);
  });

  it('reads Valiktor rules into the VALUE tier with the constant resolved', async () => {
    const out = await ask('Segment description', { summaryOnly: true });
    expect(out).toMatch(/- \[VALUE\][\s\S]*Segment\.description[^\n]*maxLength=200/);
  });

  it('shows a table the question names with no file of it in the answer', async () => {
    const out = await ask('abbreviation of segments');
    expect(out).toContain('segments.abbreviation');
  });

  it('says when the index predates the constraint rules, and keeps the answer a success', async () => {
    (cg as unknown as { queries: { setMetadata(k: string, v: string): void } }).queries.setMetadata('indexed_with_extraction_version', String(EXTRACTION_VERSION - 2));
    try {
      const out = await ask('segments description', { summaryOnly: true });
      expect(out).toContain(`extraction ${EXTRACTION_VERSION - 2}`);
      expect(out).toContain('codegraph index');
      const none = await ask('zzzunrelated', { summaryOnly: true });
      expect(none).toContain('No constraints are indexed');
      expect(none).toContain(`extraction ${EXTRACTION_VERSION - 2}`);
    } finally {
      (cg as unknown as { queries: { setMetadata(k: string, v: string): void } }).queries.setMetadata('indexed_with_extraction_version', String(EXTRACTION_VERSION));
    }
  });

  it('keeps SQL out of the answer to a question that asks for no constraints', async () => {
    const r = await handler.execute('codegraph_explore', { query: 'segments table schema' });
    expect(text(r)).not.toContain('CREATE TABLE');
    expect(text(r)).not.toContain('schema-snapshot.sql');
  });
});
