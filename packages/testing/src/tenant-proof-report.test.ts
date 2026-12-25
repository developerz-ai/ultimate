// The tenant proof's report: one line per finding with primitive, leg and where; one coded finding
// each whose fix opens with the command; nothing for a verdict that is not crossed; and never a
// value B was handed, only paths, tables and seeded ids.

import { describe, expect, test } from 'bun:test';
import type { ExerciseRecord, TenantFinding } from './exercise-report';
import {
  tenantFindingLines,
  tenantProofFindings,
  tenantProofWarnings,
} from './tenant-proof-report';
import { testName } from './test-types';

const HANDED = 'handed-secret-value@example.test';
const base = {
  kind: 'action',
  outcome: 'reached',
  statements: 0,
  effects: [],
  ms: 0,
} as const satisfies Partial<ExerciseRecord>;
const crossed: ExerciseRecord = {
  ...base,
  name: 'readFile',
  tenant: {
    verdict: 'crossed',
    findings: [
      { code: 'X_TENANT_LEAK', leg: 'before', path: 'output.items[0].url' },
      { code: 'X_TENANT_WRITE_CROSSED', leg: 'after', table: 'files', id: 'f-1' },
    ],
  },
};
const proven: ExerciseRecord = { ...base, name: 'readPost', tenant: { verdict: 'proven' } };
const unproven: ExerciseRecord = {
  ...base,
  name: 'boom',
  tenant: { verdict: 'unproven', reason: HANDED },
};

describe(testName('unit', 'tenant proof report'), () => {
  test('one line per finding: primitive, leg, and the path or the table and id', () => {
    expect(tenantFindingLines([proven, crossed, unproven])).toEqual([
      'action readFile · before · X_TENANT_LEAK output.items[0].url',
      'action readFile · after · X_TENANT_WRITE_CROSSED files row f-1',
    ]);
  });

  test('each finding is coded, its fix opening with the one primitive rerun', () => {
    const findings = tenantProofFindings([proven, crossed]);
    expect(findings.map((f) => [f.code, f.at])).toEqual([
      ['X_TENANT_LEAK', 'action readFile'],
      ['X_TENANT_WRITE_CROSSED', 'action readFile'],
    ]);
    for (const finding of findings) expect(finding.fix).toStartWith('x exercise readFile --json');
    expect(findings[0]?.cause).toContain('output.items[0].url');
    expect(findings[1]?.cause).toContain('files row f-1');
  });

  test('the cause claims no id B chose: an input naming none of A reaches A by an unscoped statement', () => {
    // A primitive whose input carries no id — `{ occurrenceMs }` — still crosses when B's org runs
    // a statement no tenant predicate scopes: the cause must name that reading, not only the id one.
    const [leak, write] = tenantProofFindings([crossed]);
    for (const finding of [leak, write]) {
      expect(finding?.cause).not.toContain("with tenant A's ids");
      expect(finding?.cause).toContain('or by a statement no tenant predicate scopes');
      expect(finding?.fix).toContain('never by the input id alone, nor by an unscoped statement');
    }
    // A write is fixed by writing through the scoped repository, never "read".
    expect(write?.fix).toContain('then write files row f-1 through the repository scoped');
    expect(leak?.fix).toContain('then read the row behind output.items[0].url');
  });

  test('a name no shell takes verbatim is a placeholder in the fix, and nothing else is', () => {
    const odd: ExerciseRecord = { ...crossed, name: 'read $(rm -rf)' };
    expect(tenantProofFindings([odd])[0]?.fix).toStartWith('x exercise <primitive> --json');
    expect(tenantProofFindings([proven, unproven])).toEqual([]);
    expect(JSON.stringify(tenantFindingLines([odd, unproven]))).not.toContain(HANDED);
  });

  test("a tenant: 'none' job's sweep that declared no scope is fixed by crossTenant, never by a scoped repository", () => {
    const sweep: ExerciseRecord = {
      ...base,
      kind: 'job',
      name: 'expireInvites',
      tenant: {
        verdict: 'crossed',
        findings: [{ code: 'X_TENANT_LEAK', leg: 'before', path: 'output.count', sweep: true }],
      },
    };
    const [finding] = tenantProofFindings([sweep]);
    expect(finding?.fix).toStartWith('x exercise expireInvites --json');
    expect(finding?.fix).toContain(
      "crossTenant('<why expireInvites reads every org>', async () => …)",
    );
    expect(finding?.fix).not.toContain('scoped to ctx.actor');
    // The same leak on a job handed one of A's ids (no `sweep`) is B choosing A's row: scoped.
    const chosen: ExerciseRecord = {
      ...sweep,
      tenant: {
        verdict: 'crossed',
        findings: [{ code: 'X_TENANT_LEAK', leg: 'before', path: 'output.count' }],
      },
    };
    expect(tenantProofFindings([chosen])[0]?.fix).toContain('scoped to ctx.actor');
  });

  // 33.2.0 did not hunt that row, so an app green there stays green: red waits for the major.
  test("A's own x_users row alone is a warning, never a finding; a seeded row beside it stays red", () => {
    const users = { code: 'X_TENANT_LEAK', path: 'output[0].email', users: true } as const;
    const leaking = (findings: readonly TenantFinding[]): ExerciseRecord => ({
      ...base,
      kind: 'query',
      name: 'people',
      tenant: { verdict: 'crossed', findings },
    });
    const both = (['before', 'after'] as const).map((leg) => ({ ...users, leg }));
    expect(tenantProofFindings([leaking(both)])).toEqual([]);
    expect(tenantFindingLines([leaking(both)])).toEqual([]);
    // Said once, though both legs show it; a place only the second leg shows is its own line.
    expect(tenantProofWarnings([leaking(both)]).map((one) => one.code)).toEqual(['X_TENANT_LEAK']);
    const cached = { ...users, leg: 'after', path: 'output[0].name' } as const;
    expect(tenantProofWarnings([leaking([...both, cached])])).toHaveLength(2);
    // Another index of the same place, after A's own row joined the list, is the same leak.
    const shifted = { ...users, leg: 'after', path: 'output[3].email' } as const;
    expect(tenantProofWarnings([leaking([...both, shifted])])).toHaveLength(1);

    const seeded = { code: 'X_TENANT_LEAK', leg: 'before', path: 'output[0].title' } as const;
    const mixed = leaking([...both, seeded]);
    expect(tenantProofFindings([mixed]).map((one) => one.cause)).toEqual([
      expect.stringContaining('output[0].title'),
    ]);
    expect(tenantProofWarnings([mixed])).toHaveLength(1);
  });

  test("A's own x_users row is fixed by an org predicate: no repository scopes that table", () => {
    const directory: ExerciseRecord = {
      ...base,
      kind: 'query',
      name: 'admin.people',
      tenant: {
        verdict: 'crossed',
        findings: [
          { code: 'X_TENANT_LEAK', leg: 'before', path: 'output[0].email', users: true },
          { code: 'X_TENANT_LEAK', leg: 'before', path: 'output[0].title' },
          {
            code: 'X_TENANT_WRITE_CROSSED',
            leg: 'after',
            table: 'x_users',
            id: 'u-1',
            users: true,
          },
        ],
      },
    };
    const [leak, write] = tenantProofWarnings([directory]);
    const [seeded] = tenantProofFindings([directory]);
    expect(leak?.cause).toContain("A's x_users row at output[0].email");
    expect(leak?.fix).toStartWith('x exercise admin.people --json');
    expect(leak?.fix).toMatch(/where org_id = \$\{ctx\.actor\.orgId\}/);
    // The way out for a directory meant for everyone, as the entry's key is written.
    expect(leak?.fix).toContain(`"admin.people": { globalUsers: '<why>' }`);
    expect(leak?.fix).not.toContain('repository');
    // A seeded row leaking on the same leg is a finding, with its own fix.
    expect(seeded?.fix).toContain('repository scoped to ctx.actor');
    expect(write?.cause).toContain('x_users row u-1');
    expect(write?.fix).toContain('org_id');
    expect(write?.fix).not.toContain('globalUsers');
  });

  test('one leaking leg is one finding naming every field, never one per enqueue per field', () => {
    const paths = [0, 1, 2].flatMap((i) =>
      ['orgId', 'userId', 'email'].map((field) => `effect.enqueue[${i}].input.${field}`),
    );
    const noisy: ExerciseRecord = {
      ...base,
      kind: 'job',
      name: 'fanOut',
      tenant: {
        verdict: 'crossed',
        findings: (['before', 'after'] as const).flatMap((leg) =>
          paths.map((path) => ({ code: 'X_TENANT_LEAK' as const, leg, path })),
        ),
      },
    };
    const findings = tenantProofFindings([noisy]);
    expect(findings).toHaveLength(2);
    expect(findings[0]?.cause).toContain(
      'effect.enqueue[*].input.orgId, effect.enqueue[*].input.userId, effect.enqueue[*].input.email (3 each)',
    );
    expect(tenantFindingLines([noisy])).toEqual([
      'job fanOut · before · X_TENANT_LEAK effect.enqueue[*].input.orgId, effect.enqueue[*].input.userId, effect.enqueue[*].input.email (3 each)',
      'job fanOut · after · X_TENANT_LEAK effect.enqueue[*].input.orgId, effect.enqueue[*].input.userId, effect.enqueue[*].input.email (3 each)',
    ]);
  });
});
