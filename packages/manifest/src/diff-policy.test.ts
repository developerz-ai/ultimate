// Who a changed policy refuses, over labels the real combinators write.
import { describe, expect, test } from 'bun:test';
import type { Policy } from '@ultimat3/policy';
import { allow, and, can, deny, not, or } from '@ultimat3/policy';
import { diffPolicy } from './diff-policy';

const fact = ({ label, permissions }: Policy) => ({ policy: label, permissions });
const kinds = (before: Policy, after: Policy) =>
  diffPolicy('queries.job', fact(before), fact(after)).map((change) => change.kind);

const read = can('job:read');
const manage = can('job:manage');
const audit = can('job:audit');

describe('diffPolicy', () => {
  test('a policy widened by or() is additive, and one line says so', () => {
    expect(diffPolicy('queries.job', fact(read), fact(or(read, manage)))).toEqual([
      {
        kind: 'additive',
        path: 'queries.job.policy',
        detail: 'policy job:read -> or(job:read, job:manage); access widened',
      },
    ]);
  });

  test('a policy narrowed out of an or() is breaking, and names who is refused', () => {
    expect(diffPolicy('queries.job', fact(or(read, manage)), fact(read))).toEqual([
      {
        kind: 'breaking',
        path: 'queries.job.policy',
        detail:
          'policy or(job:read, job:manage) -> job:read; a caller holding only job:manage is refused',
      },
    ]);
  });

  test('and() is judged the other way round', () => {
    expect(kinds(read, and(read, manage))).toEqual(['breaking']);
    expect(kinds(and(read, manage), read)).toEqual(['additive']);
  });

  test('and() and or() inside each other are judged by who passes', () => {
    expect(kinds(and(read, manage), and(read, or(manage, audit)))).toEqual(['additive']);
    expect(kinds(and(read, or(manage, audit)), and(read, manage))).toEqual(['breaking']);
    // Neither holds the other: whoever is let in, a caller who passed is refused.
    expect(kinds(or(read, manage), or(read, audit))).toEqual(['breaking']);
  });

  test('the same callers under another wording are no change of the contract', () => {
    expect(kinds(or(read, manage), or(manage, read))).toEqual(['internal']);
    expect(kinds(or(read, and(read, manage)), read)).toEqual(['internal']);
    expect(kinds(or(read, manage), or(read, manage))).toEqual([]);
  });

  test('a label that is not all permissions falls back to the lists, and is still breaking', () => {
    for (const [before, after] of [
      [read, or(read, allow('everybody'))],
      [read, and(read, not(manage))],
      [or(read, deny('closed, for now (soon)')), read],
    ] as const) {
      expect(kinds(before, after)).toContain('breaking');
    }
  });

  test('a label its permissions do not bear out is not judged by the label', () => {
    // A file written by hand, or a grant that moved while the label stood still.
    const before = { policy: 'job:read', permissions: ['job:read'] };
    const after = { policy: 'or(job:read, job:manage)', permissions: ['job:audit', 'job:read'] };
    expect(diffPolicy('queries.job', before, after).map(({ kind, path }) => [kind, path])).toEqual([
      ['breaking', 'queries.job.policy'],
      ['breaking', 'queries.job.permissions.job:audit'],
    ]);
  });

  test('more alternatives than it follows are not judged', () => {
    const pairs = Array.from({ length: 9 }, (_, at) => or(can(`a:n${at}`), can(`b:n${at}`)));
    const wide = and(...pairs);
    expect(kinds(wide, or(wide, read))).toContain('breaking');
  });
});
