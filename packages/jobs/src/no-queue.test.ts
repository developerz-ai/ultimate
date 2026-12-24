// A process with no queue, and one with a queue nobody else reads. The refusal's `fix:` was a memory
// queue in the app's `runtime.ts`: a red test stayed red, and the app's real work moved to a heap that
// a restart empties. Here the printed line is RUN, in a test file of its own, and turns it green.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, no symlink and no recursive remove.
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os'; // why: the platform's temp root; Bun exposes none.
import { join } from 'node:path'; // why: Bun ships no path API.
import { installLogSink, isUltimateError } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { installJobDriver, resetJobDriver } from './adapter';
import type { JobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { postgresJobDriver } from './driver-pg';
import { job, resetJobs } from './job';
import { queueMustLast } from './no-queue';
import { resetJobsFacade } from './outbox';

const PACKAGES = join(import.meta.dir, '../..');
const previous = process.env['ULTIMATE_ENV'];
const inEnvironment = (value: string): void => {
  process.env['ULTIMATE_ENV'] = value;
};

const dirs: string[] = [];

afterEach(async () => {
  if (previous === undefined) delete process.env['ULTIMATE_ENV'];
  else inEnvironment(previous);
  resetJobsFacade();
  resetJobDriver();
  resetJobs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const fixOf = async (call: () => unknown): Promise<string> => {
  try {
    await call();
  } catch (error) {
    if (isUltimateError(error)) {
      expect(error.code).toBe('X_DRIVER_UNAVAILABLE');
      return error.fix;
    }
  }
  return expect.unreachable('the queue answered with no driver installed');
};

const enqueue = (): Promise<unknown> =>
  job({
    name: 'no-queue-probe',
    tenant: 'none',
    input: t.object({ id: t.string }),
    idempotencyKey: ({ id }) => id,
    retry: { attempts: 1 },
    run: () => Promise.resolve(),
  }).enqueue({ id: 'a' });

/** Each way to reach "no queue here": an enqueue, and the pg driver built with nothing to run on. */
const REFUSALS: Readonly<Record<string, () => unknown>> = {
  'an enqueue with no driver installed': enqueue,
  'a pg driver with no executor': () => postgresJobDriver().stats(),
};

/** `bun test` over one file of an app: its preload, and this workspace's packages. */
async function runTest(source: string): Promise<{ readonly ok: boolean; readonly text: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'no-queue-'));
  dirs.push(dir);
  await mkdir(join(dir, 'node_modules'));
  await symlink(PACKAGES, join(dir, 'node_modules/@ultimat3'), 'dir');
  // What `x new` writes: the double is handed back by the testing preload's scope.
  await Bun.write(join(dir, 'bunfig.toml'), '[test]\npreload = ["@ultimat3/testing/preload"]\n');
  await Bun.write(join(dir, 'service.test.ts'), source);
  const child = Bun.spawn(['bun', 'test', './service.test.ts'], {
    cwd: dir,
    env: { ...process.env, NODE_ENV: 'test' },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 30_000,
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { ok: code === 0, text: out + err };
}

/** An app's own test: a service that enqueues, reached with nothing installed. */
const SERVICE_TEST = `
import { expect, test } from 'bun:test';
import { job } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
const notify = job({ name: 'notify', tenant: 'none', input: t.object({ id: t.string }),
  idempotencyKey: ({ id }) => id, retry: { attempts: 1 }, run: () => Promise.resolve() });
test('the service enqueues', async () => {
  expect((await notify.enqueue({ id: 'a' })).deduped).toBe(false);
});
`;

describe('no queue in this process', () => {
  for (const [what, call] of Object.entries(REFUSALS)) {
    test(`${what}, in a test: the fix is the test's own queue`, async () => {
      inEnvironment('test');
      const fix = await fixOf(call);
      expect(fix).toStartWith("beforeAll(() => swapAdapter('jobs', memoryJobDriver()));");
      expect(fix).not.toContain('runtime.ts');
    });

    for (const environment of ['development', 'staging', 'production']) {
      test(`${what}, in ${environment}: the fix never offers a memory queue`, async () => {
        inEnvironment(environment);
        const fix = await fixOf(call);
        expect(fix).toStartWith(
          'postgresJobDriver({ executor })   # jobs: in apps/<app>/runtime.ts',
        );
        expect(fix).not.toMatch(/memory/i);
        expect(fix).toContain('x dev');
      });
    }
  }

  // slow: ~2 s, two `bun test` children — the one proof that the printed line works as printed.
  test('the printed fix, pasted with the imports it names, turns the red test green', async () => {
    inEnvironment('test');
    const fix = await fixOf(enqueue);
    const red = await runTest(SERVICE_TEST);
    expect(red.ok).toBe(false);
    expect(red.text).toContain('X_DRIVER_UNAVAILABLE');
    expect(red.text).toContain("swapAdapter('jobs', memoryJobDriver())");

    const [line] = fix.split('   //');
    const imports = fix.match(/import \{ \w+ \} from '[^']+'/g) ?? [];
    const green = await runTest(`${imports.join(';\n')};\n${SERVICE_TEST}\n${line}\n`);
    // The output too: a red run says why.
    expect(green).toEqual({ ok: true, text: expect.stringContaining('1 pass') });
  }, 60_000);
});

describe('a queue only its own process reads', () => {
  const installed = (environment: string, driver: JobDriver): readonly string[] => {
    inEnvironment(environment);
    const lines: string[] = [];
    const release = installLogSink((line) => lines.push(line));
    try {
      installJobDriver(driver);
    } finally {
      release();
    }
    return lines.filter((line) => line.includes('jobs.driver.in-process'));
  };

  for (const environment of ['staging', 'production']) {
    test(`is said once at the boot in ${environment}, with what it loses and how to leave it`, () => {
      const [line, ...rest] = installed(environment, memoryJobDriver());
      expect(rest).toEqual([]);
      expect(JSON.parse(line ?? '{}')).toMatchObject({
        level: 'warn',
        driver: 'memory',
        cause: expect.stringContaining('a restart'),
        fix: expect.stringMatching(/^postgresJobDriver\(\{ executor \}\) {3}# jobs: in apps\//),
      });
    });
  }

  test('a process that names no environment is a deployed one', () => {
    const inherited = process.env['NODE_ENV'];
    delete process.env['ULTIMATE_ENV'];
    delete process.env['NODE_ENV'];
    try {
      expect(queueMustLast()).toBe(true);
    } finally {
      if (inherited !== undefined) process.env['NODE_ENV'] = inherited;
    }
  });

  test('is not news in development or a test, and a stored queue never is', () => {
    expect(installed('development', memoryJobDriver())).toEqual([]);
    expect(installed('test', memoryJobDriver())).toEqual([]);
    const { stored: _, ...unsaid } = memoryJobDriver();
    expect(installed('production', unsaid)).toEqual([]);
  });
});
