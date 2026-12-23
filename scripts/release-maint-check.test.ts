// `release-maint.ts --check`, over stubbed git and registry answers: a lane in place, a superseded
// major nobody cut one for (32.x after 33.0.0), an expired one, and an answer that could not be read.

import { describe, expect, test } from 'bun:test';
import { parseChangelog } from './lib/changelog-sections';
import type { RunResult } from './lib/run';
import type { MaintLaneSeams } from './release-maint';
import { maintCheckResult } from './release-maint-check';

const CHANGELOG = parseChangelog(
  [
    '# Changelog',
    '',
    '## 32.0.0 - 2026-12-10',
    '',
    '## 31.0.0 - 2026-11-10',
    '',
    '## 30.0.0 - 2026-11-07',
    '',
  ].join('\n'),
);

const answer = (output: string, ok = true): RunResult => ({
  command: [],
  code: ok ? 0 : 128,
  ok,
  output,
  durationMs: 1,
  timedOut: false,
});

const seams = (
  branches: readonly string[],
  tags: Record<string, string>,
  over: Partial<MaintLaneSeams> = {},
): Pick<MaintLaneSeams, 'changelog' | 'today' | 'git' | 'fetch'> => ({
  changelog: CHANGELOG,
  today: '2026-12-23',
  git: async () => answer(branches.map((name) => `abc\trefs/heads/${name}`).join('\n')),
  fetch: async () => new Response(JSON.stringify({ 'dist-tags': tags, versions: {} })),
  ...over,
});

describe('unit · release-maint · --check', () => {
  test('every open window has its branch and its dist-tag: ok, naming when each closes', async () => {
    const result = await maintCheckResult(
      seams(['release/30.x', 'release/31.x'], { 'maint-30': '30.9.0', 'maint-31': '31.63.2' }),
    );
    expect(result.ok).toBe(true);
    expect(result.summary).toContain('31.x until 2027-06-10, 30.x until 2027-05-10');
  });

  test('a major superseded with no lane cut is red, branch and dist-tag each, with the command', async () => {
    const result = await maintCheckResult(seams(['release/30.x'], { 'maint-30': '30.9.0' }));
    expect(result.ok).toBe(false);
    expect(result.findings?.map((one) => one.code)).toEqual([
      'X_MAINT_LANE_ABSENT',
      'X_MAINT_LANE_ABSENT',
    ]);
    for (const one of result.findings ?? []) {
      expect(one.fix).toStartWith('bun run scripts/release-maint.ts --major 31 ');
    }
  });

  test('a lane still up after its window closed is red', async () => {
    const result = await maintCheckResult(
      seams(
        ['release/30.x', 'release/31.x'],
        { 'maint-30': '30.9.0', 'maint-31': '31.63.2' },
        { today: '2027-05-11' },
      ),
    );
    expect(result.findings?.map((one) => one.code)).toEqual(['X_MAINT_LANE_EXPIRED']);
  });

  test('an origin or a registry that does not answer is a refusal, never "no lane"', async () => {
    const all = { 'maint-30': '30.9.0', 'maint-31': '31.63.2' };
    const noGit = await maintCheckResult(
      seams([], all, { git: async () => answer('fatal: unable to access', false) }),
    );
    expect(noGit.findings?.map((one) => one.code)).toEqual(['X_MAINT_LANE_REFUSED']);
    const noNpm = await maintCheckResult(
      seams(['release/30.x', 'release/31.x'], all, {
        fetch: async () => new Response('', { status: 503 }),
      }),
    );
    expect(noNpm.findings?.map((one) => one.code)).toEqual(['X_REGISTRY_UNREACHABLE']);
  });
});
