// `health-next-sync.ts`: the next-sync row's verdict over each shape the newest next-sync.yml run
// takes — green, red, still going, stopped being scheduled, never run — and the argv its reader
// spawns, which the refusal quotes.

import { describe, expect, test } from 'bun:test';
import { judgeNextSync, nextSyncReader } from './health-next-sync';
import type { RunResult } from './run';

const NOW = Date.parse('2026-11-23T12:00:00Z');
const SHA = 'a3582d9ad13618052d8499e4ff5805c72993b717';
const MAIN_RUN = { conclusion: 'success', status: 'completed', headBranch: 'main', headSha: SHA };
const run = (fields: Record<string, unknown>, aheadBy?: number) => ({
  runs: [{ databaseId: 7, createdAt: '2026-11-23T04:41:00Z', ...fields }],
  ...(aheadBy === undefined ? {} : { aheadBy, mergeSha: SHA, blocked: 'none' }),
});
const verdict = (read: Parameters<typeof judgeNextSync>[0]) => {
  const answer = judgeNextSync(read, NOW);
  return 'verdict' in answer ? answer.verdict : answer.code;
};

describe('row next-sync · next contains the actual merge input', () => {
  test('a green run is healthy only with zero commits missing from next', () => {
    expect(verdict(run(MAIN_RUN, 0))).toBe('healthy');
    expect(judgeNextSync(run({ ...MAIN_RUN, url: 'u' }, 2), NOW)).toMatchObject({
      verdict: 'unhealthy',
      row: 'next-sync',
      id: 7,
      url: 'u',
      headSha: SHA,
      conclusion: 'success',
    });
    expect(verdict(run(MAIN_RUN))).toBe('X_HEALTH_ROW_UNREADABLE');
  });

  // was: "a green week is healthy; a red one is unhealthy and names the open issue"
  test('a red run is unhealthy and names the open issue', () => {
    const red = judgeNextSync(run({ conclusion: 'failure', url: 'u' }), NOW);
    expect('verdict' in red && red.verdict).toBe('unhealthy');
    expect('fix' in red && red.fix).toContain('next-sync: main is not merged into next');
    expect('url' in red && red.url).toBe('u');
    expect('row' in red && red.row).toBe('next-sync');
  });

  test('a run still going, or cancelled, is no verdict yet', () => {
    expect(verdict(run({ conclusion: null, status: 'in_progress' }))).toBe('unverdicted');
    expect(verdict(run({ conclusion: 'cancelled', status: 'completed' }))).toBe('unverdicted');
  });

  test('a newest run older than eight days is unhealthy: the weekly schedule stopped', () => {
    const stale = judgeNextSync(
      run({ conclusion: 'success', createdAt: '2026-11-15T11:59:59Z' }),
      NOW,
    );
    expect('verdict' in stale && stale.verdict).toBe('unhealthy');
    expect('fix' in stale && stale.fix).toContain('gh workflow run next-sync.yml');
    expect(verdict(run({ ...MAIN_RUN, createdAt: '2026-11-15T12:00:01Z' }, 0))).toBe('healthy');
  });

  test('no run yet is no verdict, and an unreadable answer is never a silent healthy', () => {
    expect(verdict({ runs: [] })).toBe('unverdicted');
    expect(verdict({ runs: { message: 'HTTP 502' } })).toBe('X_HEALTH_ROW_UNREADABLE');
  });

  test.each([
    { code: 0, output: '0\n', expected: 'healthy' },
    { code: 0, output: '2\n', expected: 'unhealthy' },
    { code: 1, output: '0\n', expected: 'X_HEALTH_ROW_UNREADABLE' },
    { code: 0, output: '', expected: 'X_HEALTH_ROW_UNREADABLE' },
    { code: 0, output: 'null', expected: 'X_HEALTH_ROW_UNREADABLE' },
    { code: 0, output: '0.5', expected: 'X_HEALTH_ROW_UNREADABLE' },
    { code: 0, output: '-1', expected: 'X_HEALTH_ROW_UNREADABLE' },
    { code: 0, output: '9007199254740992', expected: 'X_HEALTH_ROW_UNREADABLE' },
  ])(
    'compare exit $code and output "$output" gives $expected',
    async ({ code, output, expected }) => {
      const asked: string[][] = [];
      const gh = async (args: readonly string[]): Promise<RunResult> => {
        asked.push([...args]);
        const compare = args[0] === 'api';
        const evidence = args[1] === 'view';
        return {
          command: args,
          code: compare ? code : 0,
          ok: !compare || code === 0,
          output: compare
            ? output
            : evidence
              ? JSON.stringify({ jobs: [{ name: `next-sync evidence main=${SHA} blocked=none` }] })
              : JSON.stringify(run(MAIN_RUN).runs),
          durationMs: 1,
          timedOut: false,
        };
      };
      expect(verdict(await nextSyncReader('.', gh))).toBe(expected);
      expect(asked).toHaveLength(3);
      expect(asked[2]).toEqual([
        'api',
        `repos/{owner}/{repo}/compare/next...${SHA}`,
        '--jq',
        '.ahead_by',
      ]);
    },
  );

  test.each([undefined, SHA.slice(0, 7), 'main'])(
    'does not compare invalid run SHA %s',
    async (headSha) => {
      const asked: string[] = [];
      const gh = async (args: readonly string[]): Promise<RunResult> => {
        asked.push(args[0] ?? '');
        return {
          command: args,
          code: 0,
          ok: true,
          output: JSON.stringify(run({ ...MAIN_RUN, headSha }).runs),
          durationMs: 1,
          timedOut: false,
        };
      };
      expect(verdict(await nextSyncReader('.', gh))).toBe('X_HEALTH_ROW_UNREADABLE');
      expect(asked).toEqual(['run']);
    },
  );

  test.each([
    '{}',
    '{"jobs":[]}',
    '{"jobs":[{"name":"next-sync evidence main=bad blocked=none"}]}',
    '{"jobs":[{"name":"report"},{"name":"next-sync evidence main=bad blocked=none"}]}',
    '{"jobs":[{"name":"report"},{"name":"report"}]}',
    '{"jobs":[{"name":"report"},{}]}',
  ])('missing or invalid merge evidence is never healthy: %s', async (output) => {
    const gh = async (args: readonly string[]): Promise<RunResult> => ({
      command: args,
      code: 0,
      ok: true,
      durationMs: 1,
      timedOut: false,
      output: args[1] === 'list' ? JSON.stringify(run(MAIN_RUN).runs) : output,
    });
    expect(verdict(await nextSyncReader('.', gh))).toBe('X_HEALTH_ROW_UNREADABLE');
  });
});
