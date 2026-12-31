// One failed attempt was three lines (`scrape.step.failed`, `scrape.failed`, `jobs.attempt.failed`)
// and the loudest one was `error` even for a run a person stopped. Now `scrape.failed` is the
// scrape's one line: where it stopped, why, what it spent. The job's says what happens next.

import { describe, expect, test } from 'bun:test';
import { ctxOf, frozenClock, structuredLogger, UltimateError } from '@ultimat3/core';
import type { JobRunArgs, StepApi } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { fakeBrowser } from './driver-fake';
import { authFailed, browserUnreachable, scrapeTimeout } from './error-throws';
import { failureLevel, wasStopped } from './failure-level';
import type { ScrapeDefinition } from './scrape';
import { runScrape } from './scrape-run';

const coded = (code: string): UltimateError =>
  new UltimateError({ code, cause: 'stopped', fix: 'x jobs show <id>   # the run itself' });

const aborted = (reason?: unknown): AbortSignal => AbortSignal.abort(reason);

describe('unit · the level of a failure', () => {
  test('a stopped run is info, by its signal or by what it threw', () => {
    const page = scrapeTimeout('goto', 1);
    expect(failureLevel(coded('X_ABORTED'), undefined, undefined)).toBe('info');
    for (const code of ['X_ABORTED', 'X_DRAINING', 'X_JOB_LEASE_LOST']) {
      expect(failureLevel(page, aborted(coded(code)), undefined), code).toBe('info');
    }
    expect(failureLevel(page, aborted(), undefined)).toBe('info');
    // The table never makes a stop loud: the job already said who stopped it.
    expect(failureLevel(coded('X_ABORTED'), undefined, { X_ABORTED: 'error' })).toBe('info');
  });

  test('a run out of time failed; a signal nobody fired says nothing', () => {
    expect(wasStopped(aborted(coded('X_JOB_TIMEOUT')), coded('X_JOB_TIMEOUT'))).toBe(false);
    expect(wasStopped(new AbortController().signal, scrapeTimeout('goto', 1))).toBe(false);
  });

  test('a code gets its row, and anything else is error', () => {
    const levels = { X_SCRAPE_AUTH_FAILED: 'warn' } as const;
    expect(failureLevel(authFailed('orders', 'form'), undefined, levels)).toBe('warn');
    expect(failureLevel(scrapeTimeout('goto', 1), undefined, levels)).toBe('error');
    expect(failureLevel(new TypeError('x'), undefined, levels)).toBe('error');
    expect(failureLevel({ code: 'X_toString' }, undefined, {})).toBe('error');
  });
});

describe('unit · one failed attempt is one scrape line', () => {
  type Line = Record<string, unknown>;
  const URL_A = 'https://shop.test/';
  const run = async (
    over: Partial<ScrapeDefinition<{ page: number }, { id: string }>>,
    signal = new AbortController().signal,
  ): Promise<readonly Line[]> => {
    const lines: Line[] = [];
    const args: JobRunArgs<{ page: number }> = {
      input: { page: 1 },
      step: {} as StepApi,
      ctx: ctxOf({
        logger: structuredLogger({
          level: 'trace',
          writer: (line) => lines.push(JSON.parse(line) as Line),
        }),
        signal,
      }),
      attempt: 1,
      finalAttempt: false,
      progress: () => undefined,
      jobId: 'job-1',
      runId: 'run-1',
    };
    await runScrape(
      {
        name: 'orders',
        input: t.object({ page: t.number }),
        extract: t.object({ id: t.string }),
        idempotencyKey: () => 'orders',
        tenant: 'none',
        allowHosts: ['shop.test'],
        clock: frozenClock(),
        robots: { ignore: 'offline fixture, no origin to ask' },
        driver: fakeBrowser({ [URL_A]: '<p>hi</p>' }),
        run: () => Promise.resolve([]),
        ...over,
      },
      args,
    ).catch(() => undefined);
    return lines;
  };
  const loud = (lines: readonly Line[]): readonly unknown[] =>
    lines
      .filter((line) => line['level'] !== 'debug' && String(line['msg']).includes('failed'))
      .map((line) => [line['level'], line['msg'], line['code'], line['step']]);

  test('it names the step the run was in, and the step itself is not said again', async () => {
    expect(await run({ run: () => Promise.reject(scrapeTimeout('goto', 1)) })).toBeDefined();
    expect(loud(await run({ run: () => Promise.reject(scrapeTimeout('goto', 1)) }))).toEqual([
      ['error', 'scrape.failed', 'X_SCRAPE_TIMEOUT', 'body'],
    ]);
    expect(loud(await run({ run: () => Promise.resolve([{ id: 7 }]) }))).toEqual([
      ['error', 'scrape.failed', 'X_SCRAPE_OUTPUT_INVALID', 'extract'],
    ]);
    const login = {
      login: () => Promise.reject(authFailed('orders', 'form')),
      validate: () => Promise.resolve(false),
    };
    expect(
      loud(await run({ auth: login, failureLogLevels: { X_SCRAPE_AUTH_FAILED: 'warn' } })),
    ).toEqual([['warn', 'scrape.failed', 'X_SCRAPE_AUTH_FAILED', 'auth']]);
  });

  test('a code that is a secret is in no line, the step`s own included', async () => {
    const name = 'SCRAPE_FAILURE_LEVEL_KEY';
    process.env[name] = 'X_LIVE_KEY_1';
    try {
      const lines = await run({
        secrets: [name],
        run: () => Promise.reject(coded('X_LIVE_KEY_1')),
      });
      expect(JSON.stringify(lines)).not.toContain('X_LIVE_KEY_1');
      expect(loud(lines)).toEqual([['error', 'scrape.failed', '[redacted]', 'body']]);
    } finally {
      delete process.env[name];
    }
  });

  test('a run somebody stopped is one info line', async () => {
    const stop = new AbortController();
    const lines = await run(
      {
        run: async ({ page }) => {
          stop.abort(coded('X_ABORTED'));
          await page.waitFor('#never');
          return [];
        },
      },
      stop.signal,
    );
    expect(loud(lines)).toEqual([['info', 'scrape.failed', 'X_ABORTED', 'body']]);
  });

  test('a browser that never opened is a line too: the run failed before its first step', async () => {
    const down = {
      ...fakeBrowser({ [URL_A]: '<p>hi</p>' }),
      open: () => Promise.reject(browserUnreachable('fake', new Error('socket closed'))),
    };
    expect(loud(await run({ driver: down }))).toEqual([
      ['error', 'scrape.failed', 'X_SCRAPE_BROWSER_UNREACHABLE', 'open'],
    ]);
  });
});
