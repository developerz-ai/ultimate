// What is told of a run the stop caught in the middle of a line, or that never ended at all: only what
// it had printed by then, all of that, and no part of a credential that was cut in two there.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import type { ExecResult, OutputStream, Runner } from './exec';
import { guardStep } from './verify-deadline';
import { failedBeforeDeadline, stalledOutput } from './verify-stalled';
import { stepStalledFinding } from './verify-stalled-idle';
import { inOneRun } from './verify-stalled-redact';
import { recordRuns, stopStep } from './verify-stalled-stop';

const trees = tempTrees();
afterAll(() => trees.dispose());

const TOKEN = 'tok-from-env';
const FILES = ['a.test.ts', 'b.test.ts'];

interface Said {
  readonly stream?: OutputStream;
  readonly text: string;
}

/**
 * A step with one run in flight that has said `before`, says `after` once the stop has begun, and then
 * ends, or `never` does. The runs in `settled` had ended before it; one that streamed `rejected` had
 * no result.
 */
const stopped = (
  before: readonly Said[],
  { after = '', never = false, rejected = '', settled = [] as readonly Partial<ExecResult>[] } = {},
) =>
  inOneRun(async () => {
    const root = trees.make('x-last-');
    for (const file of FILES) await Bun.write(join(root, file), '');
    const said = { stdout: '', stderr: '' };
    const ended = Promise.withResolvers<void>();
    const early = [...settled];
    const runner: Runner = async (command, { onOutput }) => {
      const result = { command, code: 1, ok: false, stdout: '', stderr: '', durationMs: 1 };
      const first = early.shift();
      if (first !== undefined) return { ...result, ...first };
      if (rejected !== '' && command.includes('./a.test.ts')) {
        onOutput?.('stderr', rejected);
        return Promise.reject(new RangeError('the pipe broke'));
      }
      const say = ({ stream = 'stderr', text }: Said): void => {
        said[stream] += text;
        onOutput?.(stream, text);
      };
      before.forEach(say);
      await ended.promise;
      if (after !== '') say({ text: after });
      return never ? new Promise<never>(() => undefined) : { ...result, ...said };
    };
    const guard = guardStep(runner, `unit@${crypto.randomUUID()}`, {});
    const record = recordRuns(guard.runner);
    const options = { cwd: root, env: { API_TOKEN: TOKEN } };
    for (const [at] of settled.entries()) {
      await record.runner(['bun', 'test', `./${FILES[at] ?? ''}`], options);
    }
    if (rejected !== '') {
      const lost = record.runner(['bun', 'test', './a.test.ts'], options);
      expect(await lost.catch((error: unknown) => error)).toBeInstanceOf(RangeError);
    }
    void record.runner(['bun', 'test', './b.test.ts'], options);
    const step = await stopStep({
      selecting: { root },
      step: 'unit',
      runId: '0a1b2c3d',
      record,
      guard: {
        expire: () => {
          const expired = guard.expire();
          ended.resolve();
          return expired;
        },
      },
    });
    const stall = { idleMs: 50, quietMs: 60 };
    const { cause, fix, meta } = stepStalledFinding(
      'unit',
      stall,
      step.expiry,
      'x verify',
      step.report,
    );
    const path = String(meta?.['outputFile']);
    const kept = meta?.['outputFile'] === undefined ? '' : await Bun.file(join(root, path)).text();
    return { ...step, cause, fix, kept, shown: stalledOutput(step.expiry) ?? '' };
  });

const lastOf = async (...input: Parameters<typeof stopped>) =>
  (await stopped(...input)).report.last;

describe('the last line', () => {
  test('is what stood there at the stop, not what the child added to it while it ended', async () => {
    const before = [{ text: 'one\nwaiting for db' }];
    expect(await lastOf(before, { after: ' (gave up: SIGTERM)\ntwo\n' })).toEqual({
      line: 'waiting for db',
    });
    // Whole already, or with no more to it: as printed.
    expect(await lastOf([{ text: 'waiting for db\n' }], { after: 'bye\n' })).toEqual({
      line: 'waiting for db',
    });
    expect(await lastOf(before, { after: '\nbye' })).toEqual({ line: 'waiting for db' });
  });

  test('has no half of a credential that only its other half tells', async () => {
    for (const [first, after, line] of [
      ['dial postgres://u:hunt', 'er2@db/x\n', 'dial postgres://u:'],
      ['using tok-from-', 'env now\n', 'using'],
    ] as const)
      expect(await lastOf([{ text: first }], { after })).toEqual({ line });
    // Nothing before it is left to show.
    expect(await lastOf([{ text: 'tok-from-' }], { after: 'env\n' })).toEqual({});
  });

  test('of a run that never ended is shown too, without the word it may have been in', async () => {
    const never = true;
    expect(await lastOf([{ text: 'one\nusing tok-from-' }], { never })).toEqual({
      line: 'using [redacted]',
    });
    expect(await lastOf([{ text: 'expected 2, received 3\n' }], { never })).toEqual({
      line: 'expected 2, received 3',
    });
  });
});

describe('a run that never ended', () => {
  test('keeps what it had streamed: the failure, the file it is in, and all of it on disk', async () => {
    const red = '\nb.test.ts:\n(fail) adds [1ms]\n  expected 2, received 3\n';
    const { cause, expiry, kept, report, shown } = await stopped(
      [{ stream: 'stdout', text: `said ${TOKEN}\n` }, { text: red }, { text: 'using tok-' }],
      { never: true },
    );
    for (const text of [kept, shown]) {
      expect(text).toContain('said [redacted]\n');
      expect(text).toContain('(fail) adds [1ms]\n  expected 2, received 3\nusing [redacted]');
    }
    expect(kept).toContain(', and gave no result: what could be read of it\n');
    expect(cause).toContain(
      '; what could be read of what it printed, for one run gave no result: .x/',
    );
    expect(failedBeforeDeadline('unit', expiry, 'x verify')).toMatchObject({
      at: 'b.test.ts',
      meta: { count: 1, failed: ['(fail) adds [1ms]'] },
    });
    // It may have gone on since: no file of it is said to have been running, or to have passed.
    expect(report.files).toEqual([
      { path: 'a.test.ts', status: 'never_started' },
      { path: 'b.test.ts', status: 'unknown' },
    ]);
  });
});

describe('a run whose runner rejected before the stop', () => {
  test('keeps what it had streamed, cut as a part, and its files have no verdict', async () => {
    const { cause, expiry, fix, kept, report } = await stopped([{ text: '\nb.test.ts:\n' }], {
      rejected: `\na.test.ts:\n(fail) adds [1ms]\nusing tok-`,
    });
    expect(kept).toContain(
      '$ bun test ./a.test.ts   # gave no result: what could be read of it\n\na.test.ts:\n(fail) adds [1ms]\nusing [redacted]\n',
    );
    expect(cause).toContain(
      '; what could be read of what it printed, for one run gave no result: ',
    );
    expect(expiry.inFlight).toHaveLength(1);
    expect(report.files).toEqual([
      { path: 'a.test.ts', status: 'unknown' },
      { path: 'b.test.ts', status: 'interrupted' },
    ]);
    expect(failedBeforeDeadline('unit', expiry, 'x verify')).toMatchObject({
      at: 'a.test.ts',
      meta: { count: 1 },
    });
    expect(fix).toStartWith('x verify --only unit --json   # 2 of 2 file(s) have no verdict, ');
  });
});

test('a run started in a folder of the step is told by the names its files have from the root', async () => {
  const root = trees.make('x-last-');
  for (const file of ['a.test.ts', 'sub/a.test.ts']) await Bun.write(join(root, file), '');
  const command = ['bun', 'test', './a.test.ts'];
  const stderr = '\na.test.ts:\n';
  const { promise, resolve } = Promise.withResolvers<ExecResult>();
  const guard = guardStep(() => promise, `unit@${crypto.randomUUID()}`, {});
  const record = recordRuns(guard.runner);
  void record.runner(command, { cwd: join(root, 'sub') });
  const stopping = stopStep({
    selecting: { root },
    step: 'unit',
    runId: '0a1b2c3d',
    guard,
    record,
  });
  resolve({ command, code: 1, ok: false, stdout: '', stderr, durationMs: 1 });
  const { expiry, report } = await stopping;
  expect(report.files).toEqual([
    { path: 'a.test.ts', status: 'never_started' },
    { path: 'sub/a.test.ts', status: 'interrupted' },
  ]);
  const { cause } = stepStalledFinding(
    'unit',
    { idleMs: 50, quietMs: 60 },
    expiry,
    'x verify',
    report,
  );
  expect(cause).toContain('sub/a.test.ts');
});

describe('a run that had failed before the stop', () => {
  const green =
    '\na.test.ts:\n(pass) one [1ms]\n\n 1 pass\n 0 fail\nRan 1 test across 1 file. [2ms]';
  const hung = [{ text: '\nb.test.ts:\n' }];

  test('with no failed file to show for it is said, and the whole step is what to run', async () => {
    // Its tests passed, and then a preload's own check ended the process with an exit code.
    const { cause, fix, report } = await stopped(hung, { settled: [{ stderr: green }] });
    expect(report.redRuns).toBe(1);
    expect(cause).toContain('; 1 test run(s) had failed and named no file; ');
    expect(fix).toStartWith(
      'x verify --only unit --json   # 1 test run(s) had failed and named no ',
    );
  });

  test('with one is that file’s failure alone, and a green run is none', async () => {
    const red = green.replace('(pass)', '(fail)');
    for (const settled of [[{ stderr: red }], [{ stderr: green, code: 0, ok: true }]]) {
      const { fix, report } = await stopped(hung, { settled });
      expect(report.redRuns).toBeUndefined();
      expect(fix).toStartWith('bun test ./b.test.ts   # ');
    }
  });
});
