// `health-next-sync.ts`: the next-sync row's verdict over the newest run AND the tracking issue the
// report step files on a blocked week (a green run with an open issue is still behind), plus the
// argv its reader spawns, which the refusal quotes.

import { describe, expect, test } from 'bun:test';
import type { NextSyncRead } from './health-next-sync';
import { judgeNextSync, NEXT_SYNC_COMMAND, nextSyncReader } from './health-next-sync';
import type { RunResult } from './run';

const NOW = Date.parse('2026-11-23T12:00:00Z');
const run = (fields: Record<string, unknown>) => ({
  runs: [{ databaseId: 7, createdAt: '2026-11-23T04:41:00Z', ...fields }],
});
const clean = (fields: Record<string, unknown> = {}) => ({
  runs: [
    {
      databaseId: 7,
      createdAt: '2026-11-23T04:41:00Z',
      conclusion: 'success',
      status: 'completed',
      ...fields,
    },
  ],
  issue: [] as readonly { readonly number: number }[],
});
const verdict = (read: NextSyncRead) => {
  const answer = judgeNextSync(read, NOW);
  return 'verdict' in answer ? answer.verdict : answer.code;
};

describe('row next-sync · next still holds everything main has', () => {
  // was: "a green week is healthy; a red one is unhealthy and names the open issue"
  test('a green week with no open issue is healthy; a red run is unhealthy and names the issue', () => {
    expect(verdict(clean())).toBe('healthy');
    const red = judgeNextSync({ ...run({ conclusion: 'failure', url: 'u' }), issue: [] }, NOW);
    expect('verdict' in red && red.verdict).toBe('unhealthy');
    expect('fix' in red && red.fix).toContain('--search next-sync');
    expect('url' in red && red.url).toBe('u');
    expect('row' in red && red.row).toBe('next-sync');
  });

  test('a green run with an open tracking issue is unhealthy: the report no longer reddens the run', () => {
    const read = {
      ...clean(),
      issue: [{ number: 1741, title: 'next-sync: main is not merged into next' }],
    };
    const blocked = judgeNextSync(read, NOW);
    expect('verdict' in blocked && blocked.verdict).toBe('unhealthy');
    expect('reason' in blocked && blocked.reason).toContain('merge is still blocked');
    expect('fix' in blocked && blocked.fix).toContain('gh issue list');
    expect(verdict({ ...read, issue: [] })).toBe('healthy');
  });

  test('a green run whose issue list is unreadable is no verdict, never a silent healthy', () => {
    expect(verdict({ ...clean(), issue: undefined })).toBe('unverdicted');
    expect(verdict({ ...clean(), issue: { message: 'HTTP 502' } })).toBe('unverdicted');
    expect(verdict({ ...clean(), issue: [{ title: 'no number' }] })).toBe('unverdicted');
  });

  test('fuzzy issue titles do not block a clean week', () => {
    expect(
      verdict({
        ...clean(),
        issue: [{ number: 9, title: 'next-sync: main is not merged into next (old)' }],
      }),
    ).toBe('healthy');
    expect(verdict({ ...clean(), issue: [{ number: 9 }] })).toBe('unverdicted');
  });

  test('a full search page cannot rule out a tracking issue on a later page', () => {
    const issue = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      title: `next-sync follow-up ${i + 1}`,
    }));
    expect(verdict({ ...clean(), issue: issue.slice(1) })).toBe('healthy');
    expect(verdict({ ...clean(), issue })).toBe('unverdicted');
    expect(
      verdict({
        ...clean(),
        issue: [
          { number: 101, title: 'next-sync: main is not merged into next' },
          ...issue.slice(1),
        ],
      }),
    ).toBe('unhealthy');
  });

  test('a run still going, or cancelled, is no verdict yet', () => {
    expect(verdict({ ...run({ conclusion: null, status: 'in_progress' }), issue: [] })).toBe(
      'unverdicted',
    );
    expect(verdict({ ...run({ conclusion: 'cancelled', status: 'completed' }), issue: [] })).toBe(
      'unverdicted',
    );
  });

  test('a newest run older than eight days is unhealthy: the weekly schedule stopped', () => {
    const stale = judgeNextSync(
      { ...run({ conclusion: 'success', createdAt: '2026-11-15T11:59:59Z' }), issue: [] },
      NOW,
    );
    expect('verdict' in stale && stale.verdict).toBe('unhealthy');
    expect('fix' in stale && stale.fix).toContain('gh workflow run next-sync.yml');
    expect(verdict(clean({ createdAt: '2026-11-15T12:00:01Z' }))).toBe('healthy');
  });

  test('no run yet is no verdict, and an unreadable answer is never a silent healthy', () => {
    expect(verdict({ runs: [], issue: [] })).toBe('unverdicted');
    expect(verdict({ runs: { message: 'HTTP 502' }, issue: [] })).toBe('X_HEALTH_ROW_UNREADABLE');
  });

  test('the reader asks gh exactly what the row command says', async () => {
    const asked: string[][] = [];
    const gh = async (args: readonly string[]): Promise<RunResult> => {
      asked.push([...args]);
      return { command: args, code: 0, ok: true, output: '[]', durationMs: 1, timedOut: false };
    };
    expect(await nextSyncReader('.', gh)).toEqual({ runs: [], issue: [] });
    const replay = Bun.spawnSync(
      ['bash', '-c', `function gh { printf '%s\\0' "$@"; }; ${NEXT_SYNC_COMMAND}`],
      { timeout: 60_000 },
    );
    expect(replay.exitCode).toBe(0);
    expect(replay.stdout.toString().split('\0').filter(Boolean)).toEqual(asked.flat());
    expect(asked[1]).toEqual([
      'issue',
      'list',
      '--state',
      'open',
      '--author',
      'app/github-actions',
      '--search',
      'next-sync',
      '--limit',
      '100',
      '--json',
      'number,title',
    ]);
  });

  test('a refused issue query is no verdict, not a green week', async () => {
    const gh = async (args: readonly string[]): Promise<RunResult> => ({
      command: args,
      code: 1,
      ok: false,
      output: 'HTTP 502',
      durationMs: 1,
      timedOut: false,
    });
    const read = await nextSyncReader('.', gh);
    expect(read.issue).toBeUndefined();
    expect(verdict({ ...clean(), issue: read.issue })).toBe('unverdicted');
  });
});
