// The gate matrix's generator: every step in one part or in every shard of one split, the static
// steps beside the compiler, the services a level names, and a rewrite that touches only its rows.
// That ci.yml HOLDS these rows is `ci-workflow-shape.test.ts`'s question.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { MIN_SPLIT_PARTS, verifyPlan } from '../packages/cli/src/verify-plan';
import { SHARDABLE_STEPS } from '../packages/cli/src/verify-shard';
import { VERIFY_STEP_NAMES } from '../packages/cli/src/verify-step';
import { GROUP_SHARDS, gateParts, gateRows, PART_SERVICES, withGateRows } from './ci-gate-matrix';
import { partGaps } from './lib/ci-parts';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const named = (prefix: string) =>
  gateParts().filter((part) => part.part === prefix || part.part.startsWith(`${prefix}-`));

describe('unit · ci-gate-matrix · the parts are the gate', () => {
  test('every step once, and every shard of a split, at any shard count', () => {
    for (const shards of [GROUP_SHARDS, {}, { unit: 1, live: 1, e2e: 1 }, { unit: 9, e2e: 3 }]) {
      expect(partGaps(gateParts(shards), VERIFY_STEP_NAMES, SHARDABLE_STEPS)).toEqual([]);
    }
  });

  test('each group is split as the table says, and every name in the table is a group', () => {
    for (const [group, total] of Object.entries(GROUP_SHARDS)) {
      expect({ [group]: named(group).length }).toEqual({ [group]: total });
    }
  });

  // A shard may name no other step, so `typecheck` cannot ride with a split `e2e`: it joins the
  // static part, which the runner starts with the compiler alone.
  test('no shard names a step that cannot be split; the rest is one static part, no services', () => {
    const parts = gateParts();
    const sharded = parts.filter((part) => part.shard !== undefined);
    expect(
      sharded.flatMap((part) => part.only.filter((s) => !SHARDABLE_STEPS.includes(s))),
    ).toEqual([]);
    const fixed = parts.at(-1);
    expect(fixed?.part).toBe('static');
    expect(fixed?.shard).toBeUndefined();
    expect(fixed?.needs).toBe('none');
    expect(fixed?.only).toContain('typecheck');
    expect(fixed?.only).toContain('eval');
  });

  test('a group needs what the plan says it needs', () => {
    const plan = new Map(
      verifyPlan(MIN_SPLIT_PARTS).flatMap((p) => p.only.map((s) => [s, p.needs] as const)),
    );
    const split = gateParts().filter((part) => part.part !== 'static');
    expect(split.length).toBeGreaterThan(0);
    expect(
      split.flatMap((part) => part.only.filter((step) => plan.get(step) !== part.needs)),
    ).toEqual([]);
  });

  test('a row carries its level`s services and URLs, and a level with none carries neither', () => {
    for (const row of gateRows()) {
      const given = PART_SERVICES[row['needs'] as keyof typeof PART_SERVICES];
      expect([row['services'], row['urls']]).toEqual([given?.services, given?.urls]);
    }
    expect(PART_SERVICES.none).toBeUndefined();
  });
});

describe('unit · ci-gate-matrix · the rewrite', () => {
  const doc =
    'a: 1\n  include:\n    # gate-matrix:begin — note\n    - part: old\n    # gate-matrix:end\nb: 2\n';

  test('replaces the rows between the markers, keeps every other line, and is idempotent', () => {
    const once = withGateRows(doc, [{ part: 'x', only: 'unit,job', shard: '1/2' }]);
    expect(once).toBe(
      'a: 1\n  include:\n    # gate-matrix:begin — note\n    - part: x\n      only: unit,job\n      shard: 1/2\n    # gate-matrix:end\nb: 2\n',
    );
    expect(withGateRows(once ?? '', [{ part: 'x', only: 'unit,job', shard: '1/2' }])).toBe(
      once ?? '',
    );
  });

  test('what it writes parses back as the rows, every value a string', () => {
    const text = withGateRows('include:\n  # gate-matrix:begin\n  # gate-matrix:end', gateRows());
    expect(Bun.YAML.parse(text ?? '')).toEqual({ include: gateRows() });
  });

  test('a missing or reversed marker is refused, never a rewrite of the wrong lines', () => {
    expect(withGateRows('include: []\n', [])).toBeUndefined();
    expect(withGateRows('# gate-matrix:begin\n', [])).toBeUndefined();
    expect(withGateRows('# gate-matrix:end\n# gate-matrix:begin\n', [])).toBeUndefined();
  });

  test('without --write the script writes nothing, and an unknown flag is no wish to write', async () => {
    const run = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, 'scripts/ci-gate-matrix.ts', ...args, '--json'], {
        cwd: repoRoot(),
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 60_000,
      });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { out, err, code };
    };
    const before = await Bun.file(`${repoRoot()}/.github/workflows/ci.yml`).text();
    const dry = await run();
    expect([dry.code, JSON.parse(dry.out).data.rows.length]).toEqual([0, gateRows().length]);
    expect(await Bun.file(`${repoRoot()}/.github/workflows/ci.yml`).text()).toBe(before);
    const bad = await run('--shards');
    expect(bad.code).not.toBe(0);
    const [refused] = JSON.parse(bad.out).findings;
    expect(refused.fix).toBe('bun run scripts/ci-gate-matrix.ts --json   # then --write');
  });
});
