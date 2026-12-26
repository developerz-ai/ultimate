// What `contract-diff` says of a policy that moved, through real git and the manifest the CLI
// projects from the registry: a base written before `policyTree` is judged all the same, a move
// the manifest cannot judge is a warning, and a pull request whose base was never fetched is a
// finding: it was compared with itself. Nothing here turns a step red that 33.2.0 left green.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { action, resetActions } from '@ultimat3/action';
import { registerActions } from '@ultimat3/action/loader';
import type { Manifest } from '@ultimat3/manifest';
import { buildManifest, frameworkSources, MANIFEST_FILENAME } from '@ultimat3/manifest';
import type { Policy } from '@ultimat3/policy';
import {
  and,
  can,
  clearPermissions,
  definePermissions,
  knownPermissions,
  or,
  permissionDeclarationSites,
  restorePermissions,
} from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { TempTree } from '@ultimat3/testing';
import { TEMP_TREE_GIT_ENV, tempTree } from '@ultimat3/testing';
import { policyFacts, writeAppManifest } from './app-manifest';
import { git } from './cmd-upgrade-fixture';
import { exec } from './exec';
import { manifestStaleness } from './manifest-staleness';
import { renderHuman } from './output';
import { contractDiffOutcome } from './verify-contract-diff';

const CI = { GITHUB_BASE_REF: 'main' };
const known = knownPermissions();
const sites = permissionDeclarationSites();

let tree: TempTree;
beforeEach(() => {
  resetActions();
  clearPermissions();
  definePermissions(['org:read', 'connector:manage', 'org:admin']);
  tree = tempTree('x-contract-policy-');
});
afterEach(async () => {
  resetActions();
  restorePermissions(known, sites);
  await tree.dispose();
});

const read = (): Policy => can('org:read');
const either = (): Policy => or(can('org:read'), can('connector:manage'));

/** The manifest `x manifest` writes for an app whose operations carry these rules. */
const built = (rules: Readonly<Record<string, Policy>>, version = '1.0.0'): Manifest => {
  resetActions();
  registerActions(
    Object.fromEntries(
      Object.entries(rules).map(([name, policy]) => [
        name,
        action({
          input: t.object({ id: t.string }),
          output: t.object({ ok: t.boolean }),
          policy,
          handle: async () => ({ ok: true }),
        }),
      ]),
    ),
  );
  return buildManifest(
    frameworkSources({ app: { name: 'fixture', version }, policies: policyFacts() }),
  );
};

/** As 33.2.0 wrote it: no `policyTree`, no `records`, and the id that body hashes to. */
const as332 = (manifest: Manifest): Manifest => {
  const { buildId: _id, ...body } = manifest;
  return buildManifest({
    ...body,
    actions: body.actions.map(({ policyTree: _tree, records: _records, ...fact }) => fact),
  });
};

/** `base` on `main`, and a pull request that commits `head` beside its code. */
const pullRequest = async (base: Manifest, head: Manifest): Promise<string> => {
  const dir = tree.path;
  await git(dir, 'init', '-q');
  for (const [branch, manifest] of [
    ['main', base],
    ['feature', head],
  ] as const) {
    await git(dir, 'checkout', '-qB', branch);
    await writeAppManifest(dir, manifest);
    await Bun.write(join(dir, 'branch.txt'), branch);
    await git(dir, 'add', '-A');
    await git(dir, '-c', 'commit.gpgsign=false', 'commit', '-qm', branch);
    if (branch === 'main') await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  }
  return dir;
};

const OPERATIONS = ['operation', 'operationItems', 'cancelOperation', 'pauseOperation'];
const rulesOf = (rule: () => Policy) => ({
  connectors: either(),
  ...Object.fromEntries(OPERATIONS.map((name) => [name, rule()])),
});

describe('contract-diff · a policy that moved in a pull request', () => {
  test('a permission joined by or() is green, against a base 33.2.0 wrote', async () => {
    const head = built(rulesOf(either));
    const dir = await pullRequest(as332(built(rulesOf(read))), head);
    const outcome = await contractDiffOutcome(dir, exec, built(rulesOf(either)), CI);
    expect([outcome.ok, outcome.findings, outcome.warnings]).toEqual([true, [], undefined]);
  });

  test('an alternative dropped is red, against the same base, and names who is refused', async () => {
    const head = built(rulesOf(read));
    const dir = await pullRequest(as332(built(rulesOf(either))), head);
    const outcome = await contractDiffOutcome(dir, exec, head, CI);
    expect(outcome.findings.map((one) => one.code)).toEqual(['X_MANIFEST_BREAKING']);
    expect(outcome.findings[0]?.cause).toStartWith('4 breaking change(s)');
    expect(outcome.findings[0]?.cause).toContain(
      'callers with connector:manage and without org:read are refused now',
    );
  });

  test('a new action under a rule already in use is green', async () => {
    const head = built({ connectors: either(), second: either(), third: read() });
    const dir = await pullRequest(as332(built({ connectors: either() })), head);
    expect((await contractDiffOutcome(dir, exec, head, CI)).findings).toEqual([]);
  });

  test('a rule the manifest cannot judge is green, and a warning that says so', async () => {
    // `org:read` twice, each with a condition of its own: dropping the second clause refuses an
    // `org:admin` the first one's condition does not hold for, and no manifest says so.
    const own = (): Policy => can('org:read', () => false);
    const twice = (): Policy => or(own(), and(can('org:read'), can('org:admin')));
    const before = built({ operation: twice() });
    const head = built({ operation: own() });
    const dir = await pullRequest(before, head);
    const outcome = await contractDiffOutcome(dir, exec, head, CI);
    expect([outcome.ok, outcome.findings]).toEqual([true, []]);
    expect(outcome.warnings).toEqual([
      expect.stringMatching(
        /^X_MANIFEST_BREAKING was not judged: actions\.operation\.policy: .*cannot tell.* — fix: x policy list/,
      ),
    ]);
    // Green, and the terminal has the policy and the command all the same, not a number.
    const steps = [{ name: 'contract-diff' as const, durationMs: 1, ...outcome }];
    const printed = renderHuman({ ok: true, command: 'verify', summary: 'ok', steps });
    expect(printed).toMatch(/! X_MANIFEST_BREAKING was not judged: .* — fix: .*x policy list/);
    // A major already says that callers may break: there is nothing left to compare by hand.
    const major = built({ operation: own() }, '2.0.0');
    expect((await contractDiffOutcome(dir, exec, major, CI)).warnings).toBeUndefined();
  });
});

describe('contract-diff · an app that only upgraded', () => {
  test('its committed manifest is neither broken nor stale, composite rules and all', async () => {
    const now = built(rulesOf(either));
    expect(now.actions.some((fact) => fact.policyTree !== undefined)).toBe(true);
    const dir = await pullRequest(as332(now), as332(now));
    for (const env of [CI, {}]) {
      const outcome = await contractDiffOutcome(dir, exec, now, env);
      expect([outcome.ok, outcome.findings, outcome.warnings]).toEqual([true, [], undefined]);
    }
    expect(await manifestStaleness(dir, now)).toEqual([]);
  });
});

describe('contract-diff · a base that cannot be read', () => {
  const told = async (dir: string, head: Manifest, env: Readonly<Record<string, string>>) => {
    const outcome = await contractDiffOutcome(dir, exec, head, env);
    // Green where 33.2.0 was green: a stricter verdict waits for the next major. A finding all the
    // same: a green step prints its warnings as a number.
    expect([outcome.ok, outcome.warnings]).toEqual([true, undefined]);
    expect(outcome.findings.map((one) => one.code)).toEqual(['X_MANIFEST_BREAKING']);
    return { cause: outcome.findings[0]?.cause, fix: outcome.findings[0]?.fix ?? '' };
  };

  test('a base that was not fetched: the pull request was compared with itself, and says so', async () => {
    const head = built({ operation: read() });
    const dir = await pullRequest(built({ operation: either() }), head);
    const { cause, fix } = await told(dir, head, { GITHUB_BASE_REF: 'release' });
    expect(cause).toMatch(
      /^not judged, nothing was compared: origin\/release is not fetched, .*itself/,
    );
    expect(fix).toStartWith('git fetch --no-tags origin release   # in the workflow, ');
  });

  test('the checkout actions/checkout leaves, one commit and no base', async () => {
    const head = built({ operation: read() });
    const origin = await pullRequest(built({ operation: either() }), head);
    const dir = join(origin, 'clone');
    await git(origin, 'init', '-q', dir);
    await git(dir, 'remote', 'add', 'origin', `file://${origin}`);
    await git(dir, 'fetch', '-q', '--depth', '1', 'origin', 'feature:refs/remotes/pull/1/merge');
    await git(dir, 'checkout', '-q', '--detach', 'refs/remotes/pull/1/merge');
    const { fix } = await told(dir, head, CI);
    // Its own fix, as printed, makes the base readable and the break seen.
    const ran = await exec(['sh', '-c', fix], { cwd: dir, env: TEMP_TREE_GIT_ENV });
    expect(ran.ok).toBe(true);
    expect((await contractDiffOutcome(dir, exec, head, CI)).ok).toBe(false);
  });

  test('a base whose file is no manifest', async () => {
    const head = built({ operation: read() });
    const dir = tree.path;
    await pullRequest(built({ operation: either() }), head);
    await git(dir, 'checkout', '-qB', 'damaged');
    await Bun.write(join(dir, MANIFEST_FILENAME), '<<<<<<< ours\n');
    await git(dir, '-c', 'commit.gpgsign=false', 'commit', '-qam', 'damaged');
    await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const { cause, fix } = await told(dir, head, CI);
    expect(cause).toContain('is not a manifest');
    expect(fix).toStartWith('git show ');
  });
});
