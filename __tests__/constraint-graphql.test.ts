import { describe, it, expect, beforeAll } from 'vitest';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { blankGraphqlNoise } from '../src/extraction/constraints/graphql';
import { mayHoldConstraintsAt } from '../src/extraction/constraints';
import type { ExtractionResult, Node } from '../src/types';

const SCHEMA = `"""
The root.
"""
type Query {
  segment(id: ID!): Segment
}

enum SegmentStatus {
  ACTIVE
  ARCHIVED
}

# a comment with input Fake { x: String! }
input CreateSegmentMutationInput {
  abbreviation: String!
  "Free text."
  description: String
  nameEn: String
  nameJa: String!
  status: SegmentStatus! = ACTIVE
  tags: [String!]!
}
`;

describe('GraphQL input types', () => {
  let r: ExtractionResult;
  let rules: Node[];
  beforeAll(() => {
    r = extractFromSource('graphql/schema.graphql', SCHEMA);
    rules = r.nodes.filter((n) => n.kind === 'constraint');
  });
  const find = (name: string) => rules.find((n) => n.name === name)!;

  it('reads each field of an input as required or optional, with its owner', () => {
    expect(find('abbreviation').constraint).toMatchObject({ tier: 'type', origin: 'graphql', owner: 'CreateSegmentMutationInput', normalizedTarget: 'abbreviation', normalized: { required: true, nullable: false } });
    expect(find('description').constraint!.normalized).toEqual({ nullable: true });
    expect(find('nameJa').constraint!.normalizedTarget).toBe('name_ja');
    expect(find('status').constraint).toMatchObject({ valueType: 'SegmentStatus!', normalized: { required: true, nullable: false } });
    expect(find('tags').constraint!.valueType).toBe('[String!]!');
  });

  it('makes constraints and a file node only, and skips comments, descriptions and object types', () => {
    expect([...new Set(r.nodes.map((n) => n.kind))].sort()).toEqual(['constraint', 'file']);
    expect(rules.some((n) => n.constraint!.owner === 'Fake' || n.name === 'segment')).toBe(false);
    expect(rules).toHaveLength(6);
  });

  it('keeps the line of a field', () => {
    expect(find('nameJa').startLine).toBe(19);
  });

  it('blanks noise without moving an offset', () => {
    const blank = blankGraphqlNoise(SCHEMA);
    expect(blank.length).toBe(SCHEMA.length);
    expect(blank.split('\n').length).toBe(SCHEMA.split('\n').length);
    expect(blank).not.toContain('Free text');
  });

  it('is a file that may hold constraints', () => {
    expect(mayHoldConstraintsAt('a/schema.graphqls', '')).toBe(true);
  });
});
