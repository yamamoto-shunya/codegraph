/**
 * `GET /api/constraints` — the project-wide constraint index, or one file's
 * full tier/mismatch report.
 *
 * The overview deliberately sends identities only, never expressions or
 * bounds. The file report goes through the same formatter as MCP, including
 * its secret-field redaction and completeness notes.
 */

import type { CodeGraph } from '../../index';
import type { ConstraintTier } from '../../types';
import { resolveRequestedFile } from './source';
import { badRequest, intParam, optionalTextParam } from './respond';
import { toPosixPath } from './wire';

const TIERS = new Set<ConstraintTier>(['db', 'type', 'value']);
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const REPORT_BUDGET = 24_000;

export interface WireConstraintEntry {
  id: string;
  file: string;
  line: number;
  tier: ConstraintTier;
  ruleKind: string;
  target: string;
  owner?: string;
}

export interface WireConstraintReport {
  text: string;
  shown: number;
  omitted: number;
  mismatches: number;
}

export interface WireConstraints {
  total: number;
  offset: number;
  limit: number;
  counts: Record<ConstraintTier, number>;
  entries: WireConstraintEntry[];
  report?: WireConstraintReport;
}

export function buildConstraints(cg: CodeGraph, projectRoot: string, query: URLSearchParams): WireConstraints {
  const requestedFile = query.get('file');
  if (requestedFile !== null) {
    if (requestedFile.trim() === '') throw badRequest('Parameter "file" must not be empty.');
    const resolved = resolveRequestedFile(cg, projectRoot, requestedFile);
    const fileEntries = cg.getConstraintsInFiles([resolved.storedPath]);
    const counts = countTiers(fileEntries);
    const report = cg.getConstraintReport({
      scope: resolved.storedPath,
      files: [resolved.storedPath],
      maxChars: REPORT_BUDGET,
      mode: 'summary',
    });
    return {
      total: fileEntries.length,
      offset: 0,
      limit: MAX_LIMIT,
      counts,
      entries: fileEntries.slice(0, MAX_LIMIT).map(toWireEntry),
      report: {
        text: report.text,
        shown: report.shown,
        omitted: report.omitted,
        mismatches: report.mismatches,
      },
    };
  }

  const all = cg.getConstraints().filter(({ constraint }) => TIERS.has(constraint.tier));
  const counts = countTiers(all);
  const rawTier = query.get('tier');
  if (rawTier !== null && !TIERS.has(rawTier as ConstraintTier)) {
    throw badRequest('Parameter "tier" must be one of: db, type, value.');
  }
  const tier = rawTier as ConstraintTier | null;
  const search = query.has('q') ? optionalTextParam(query, 'q').trim().toLowerCase() : '';
  const offset = intParam(query, 'offset', { min: 0, max: 1_000_000, default: 0 });
  const limit = intParam(query, 'limit', { min: 1, max: MAX_LIMIT, default: DEFAULT_LIMIT });

  const filtered = all.filter(({ node, constraint }) => {
    if (tier !== null && constraint.tier !== tier) return false;
    if (search === '') return true;
    return [constraint.targetSymbol, constraint.owner ?? '', node.filePath, constraint.ruleKind]
      .some((value) => value.toLowerCase().includes(search));
  });

  return {
    total: filtered.length,
    offset,
    limit,
    counts,
    entries: filtered.slice(offset, offset + limit).map(toWireEntry),
  };
}

function countTiers(entries: ReturnType<CodeGraph['getConstraints']>): Record<ConstraintTier, number> {
  const counts: Record<ConstraintTier, number> = { db: 0, type: 0, value: 0 };
  for (const entry of entries) {
    if (TIERS.has(entry.constraint.tier)) counts[entry.constraint.tier]++;
  }
  return counts;
}

function toWireEntry(entry: ReturnType<CodeGraph['getConstraints']>[number]): WireConstraintEntry {
  const wire: WireConstraintEntry = {
    id: entry.node.id,
    file: toPosixPath(entry.node.filePath),
    line: entry.node.startLine,
    tier: entry.constraint.tier,
    ruleKind: entry.constraint.ruleKind,
    target: entry.constraint.targetSymbol,
  };
  if (entry.constraint.owner) wire.owner = entry.constraint.owner;
  return wire;
}
