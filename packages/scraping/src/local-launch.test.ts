// What goes with a browser started for one session: its profile, and the wait for it to start.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no directory-existence primitive.
import { existsSync } from 'node:fs';
import { UltimateError } from '@ultimat3/core';
import { fakeCdpBrowser } from './cdp-fake-fixture';
import type { CdpBrowserLike } from './cdp-port';
import type { LocalLaunch } from './local-launch';
import { startLocal } from './local-launch';

const stopped = new UltimateError({
  code: 'X_ABORTED',
  cause: 'somebody stopped the run',
  fix: 'x jobs show <id>   # the run itself',
});

const starting = (
  over: Partial<Pick<LocalLaunch, 'signal' | 'options' | 'launch' | 'end'>> = {},
) => {
  const asked: Record<string, unknown>[] = [];
  const closed: string[] = [];
  const answer = Promise.withResolvers<CdpBrowserLike>();
  const browser: CdpBrowserLike = {
    ...fakeCdpBrowser({ url: 'https://shop.test/', html: '<p>hi</p>' }),
    close: () => {
      closed.push('browser');
      return Promise.resolve();
    },
  };
  const started = startLocal({
    driver: 'puppeteer',
    options: { args: [] },
    launch: (options) => {
      asked.push(options as Record<string, unknown>);
      return answer.promise;
    },
    end: (late) => late.close(),
    ...over,
  });
  const profile = (): string => String(asked[0]?.['userDataDir']);
  return { started, answer, browser, asked, closed, profile };
};

const gone = async (path: string): Promise<void> => {
  const until = performance.now() + 5_000;
  while (existsSync(path)) {
    if (performance.now() > until) expect.unreachable(`${path} is still there`);
    await new Promise((next) => setImmediate(next));
  }
};

const failure = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => expect.unreachable('it started'),
    (error: unknown) => error,
  );

describe('unit · a browser started for one session', () => {
  test('gets a profile of its own, which goes when it does', async () => {
    const { started, answer, browser, profile } = starting();
    answer.resolve(browser);
    const { forget } = await started;
    expect(existsSync(profile())).toBe(true);
    await forget();
    expect(existsSync(profile())).toBe(false);
  });

  test.each<[string, LocalLaunch['options']]>([
    ['userDataDir', { args: [], userDataDir: '/srv/profile' }],
    ['a switch', { args: ['--user-data-dir=/srv/profile'] }],
  ])('a profile the app named, by %s, is handed on and never removed', async (_how, options) => {
    const { started, answer, browser, asked } = starting({ options });
    answer.resolve(browser);
    await (await started).forget();
    expect(asked).toEqual([options]);
  });

  test('a launch that fails is unreachable, and leaves no profile', async () => {
    const { started, answer, profile } = starting();
    answer.reject(new Error('Failed to launch'));
    expect(await failure(started)).toBeUltimateError('X_SCRAPE_BROWSER_UNREACHABLE');
    await gone(profile());
  });

  test('a run stopped meanwhile does not wait for it; one that comes late is closed', async () => {
    const stop = new AbortController();
    const { started, answer, browser, closed, profile } = starting({ signal: stop.signal });
    const refused = failure(started);
    stop.abort(stopped);
    expect(await refused).toBe(stopped);
    expect(closed).toEqual([]);
    answer.resolve(browser);
    await gone(profile());
    expect(closed).toEqual(['browser']);
  });

  test('a run stopped before is refused, and starts none', async () => {
    const { started, asked } = starting({ signal: AbortSignal.abort(stopped) });
    expect(await failure(started)).toBe(stopped);
    expect(asked).toEqual([]);
  });
});
