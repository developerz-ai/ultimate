// Axiom 3, applied to this package's own seam: "every wait goes through the clock" is a rule, so
// it is a build error. Without this file the rule is a sentence in a header comment, and the first
// `await Bun.sleep(800)` somebody adds to a retry loop makes one test file take a minute.

import { describe, expect, test } from 'bun:test';

/** Every file that dials the platform's own `fetch`, and no others. */
const DEADLINE_FILES = new Set(['http.ts', 'robots-fetch.ts']);

/**
 * The raw-CDP launcher and its wire (moved from `@ultimat3/testing` in 31.0.0). Their deadlines are
 * on a CHILD PROCESS — a Chrome that has not answered, a SIGTERM's grace before SIGKILL — and
 * belong to the operating system's time, not the run's: under a frozen test clock they would fire
 * on the next microtask and kill a browser that was starting. Pinned by name, so a new file is not.
 */
const PROCESS_DEADLINE_FILES = new Set([
  'cdp-connection.ts',
  // The remote CDP socket's upgrade deadline (#1410): the same handshake `cdp-connection.ts`
  // bounds, on a socket the OS owns — a frozen clock would cut every dial before it answered.
  'cdp-socket.ts',
  'cdp-launch.ts',
  'cdp-launch-attempt.ts',
  'cdp-launch-probe.ts',
  'cdp-launch-profile.ts',
  'cdp-launch-reap.ts',
  'cdp-launch-wire.ts',
]);

const TIMERS = /\b(?:setTimeout|setInterval|Bun\.sleep|AbortSignal\.timeout)\s*\(/;

describe('unit · no file here may make time pass — core’s SleepClock does', () => {
  test('nothing outside the clock reaches for a timer', async () => {
    const glob = new Bun.Glob('*.ts');
    const offenders: string[] = [];
    for await (const path of glob.scan({ cwd: import.meta.dir, absolute: false })) {
      if (path.endsWith('.test.ts')) continue;
      const source = await Bun.file(`${import.meta.dir}/${path}`).text();
      // Comments quote the banned spellings on purpose (they explain why the rule exists), so the
      // scan reads code only — a rule that could be defeated by a comment is not a rule.
      const code = source.replaceAll(/\/\/[^\n]*|\/\*[\S\s]*?\*\//g, '');
      if (!TIMERS.test(code) || PROCESS_DEADLINE_FILES.has(path)) continue;
      // These hand ONE deadline each to the platform's own `fetch`, which is not a wait this
      // package performs — and under a test clock a slept deadline fires on the next microtask
      // and cancels every request. Pinned here, in one place, with the reason. The exemption is
      // for `AbortSignal.timeout` ALONE: a real timer in one of these files still offends.
      if (DEADLINE_FILES.has(path) && !/\b(?:setTimeout|setInterval|Bun\.sleep)\s*\(/.test(code)) {
        continue;
      }
      offenders.push(path);
    }
    expect(offenders).toEqual([]);
  });

  test('the scan can see a violation — it is not vacuously green', async () => {
    // The failure mode this file exists to prevent, one level up: a matcher that matches nothing
    // makes every assertion above it meaningless.
    expect(TIMERS.test('await Bun.sleep(800);')).toBe(true);
    expect(TIMERS.test('const t = setTimeout(fn, 10);')).toBe(true);
    expect(TIMERS.test('await clock.sleep(800);')).toBe(false);
  });
});
