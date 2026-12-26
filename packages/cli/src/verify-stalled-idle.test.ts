// The idle limit on real children: one that goes quiet is stopped by the deadline's kill and named
// with its last line; one that keeps printing, or works silently on a CPU, is left to finish.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive; the floor file is a real file in a real root.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { realPerformanceNow } from '@ultimat3/testing';
import { exec } from './exec';
import type { StepActivity } from './verify-deadline';
import { guardStep } from './verify-deadline';
import { VERIFY_FLOOR_FILE } from './verify-floor';
import { runVerify } from './verify-run';
import { raceIdle, stalledOutcome } from './verify-stalled-idle';
import { recordRuns } from './verify-stalled-stop';
import type { StepOutcome, VerifyStep } from './verify-step';
import { DEFAULT_IDLE_TIMEOUT_MS, stepIdleMs } from './verify-step-deadline';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const bun = (script: string): readonly string[] => [process.execPath, '-e', script];

// real-clock: each child below runs on its own process's time; none outlives 20 s if a kill missed.
const QUIET = "console.log('waiting on the socket'); await Bun.sleep(20_000);";
const CHATTY =
  "for (let i = 0; i < 20; i += 1) { console.log('tick ' + i); await Bun.sleep(100); }";
const BUSY = 'const end = Date.now() + 1_500; while (Date.now() < end) {}';

const IDLE_MS = 600;

/** A real stall is reported only where the platform reads a child's CPU: never on Windows. */
const cpuRead = test.skipIf(process.platform === 'win32');

describe('raceIdle, on real children', () => {
  cpuRead(
    'a child that goes quiet is stopped as stalled, its last line named, nothing left',
    async () => {
      const guard = guardStep(exec, `idle-quiet-${crypto.randomUUID().slice(0, 8)}`);
      const record = recordRuns(guard.runner);
      const started = performance.now();
      const raced = await raceIdle(
        record.runner(bun(QUIET), { cwd: process.cwd() }),
        guard,
        IDLE_MS,
      );
      expect(raced.stalled).toBe(true);
      // Within the limit and a few ticks, never the child's 20 s.
      expect(performance.now() - started).toBeLessThan(10_000);
      if (!raced.stalled) return;
      const pids = guard.activity().pids;
      const last = record.last();
      const expiry = await guard.expire();
      expect(last?.()).toEqual({ line: 'waiting on the socket' });
      const stopped = { expiry, report: { last: last?.() ?? {} } };
      const outcome = stalledOutcome('unit', raced.stall, stopped, 'x verify');
      expect(outcome.ok).toBe(false);
      const [finding] = outcome.findings;
      expect(finding?.code).toBe('X_VERIFY_STEP_STALLED');
      expect(finding?.cause).toContain('step "unit"');
      expect(finding?.cause).toContain('"waiting on the socket"');
      expect(finding?.fix).toContain('x verify --only unit --json');
      expect(finding?.fix).toContain('"idleTimeoutMs": { "unit": <milliseconds> }');
      expect(pids.length).toBe(1);
      for (const pid of pids) expect(alive(pid)).toBe(false);
    },
  );

  test('a child that keeps printing past the limit is not stopped', async () => {
    const guard = guardStep(exec, `idle-chatty-${crypto.randomUUID().slice(0, 8)}`);
    const raced = await raceIdle(guard.runner(bun(CHATTY), { cwd: process.cwd() }), guard, IDLE_MS);
    expect(raced.stalled).toBe(false);
    if (raced.stalled) return;
    expect(raced.value.ok).toBe(true);
    expect(raced.value.stdout).toContain('tick 19');
  });

  test('a silent child busy on a CPU (tsc, a failures-only bun test) is not stopped', async () => {
    const guard = guardStep(exec, `idle-busy-${crypto.randomUUID().slice(0, 8)}`);
    const raced = await raceIdle(guard.runner(bun(BUSY), { cwd: process.cwd() }), guard, 300);
    expect(raced.stalled).toBe(false);
  });

  test('where no CPU can be read, silence alone stops nothing: the deadline still holds', async () => {
    const guard = guardStep(exec, `idle-blind-${crypto.randomUUID().slice(0, 8)}`);
    const short = 'await Bun.sleep(1_000);';
    const raced = await raceIdle(guard.runner(bun(short), { cwd: process.cwd() }), guard, 200, {
      readCpu: async () => undefined,
    });
    expect(raced.stalled).toBe(false);
  });
});

describe('raceIdle, judged on what is true after the CPU read', () => {
  test('a child that prints while the CPU is being read is not stalled on the older snapshot', async () => {
    // real-clock: the same clock raceIdle reads.
    const start = realPerformanceNow();
    let lastAt = start;
    const guard = {
      activity: (): StepActivity => ({ lastAt, pids: [], inFlight: 1 }),
    };
    const raced = await raceIdle(
      // real-clock: raceIdle measures silence on realPerformanceNow, which no fake timer moves.
      Bun.sleep(600).then(() => 'done'),
      guard,
      100,
      {
        waited: () => 0,
        // Silent until the limit has passed, then it prints DURING every read: the read that would
        // stop it is the one a line landed in.
        readCpu: async () => {
          if (realPerformanceNow() - start >= 100) lastAt = realPerformanceNow();
          return new Map();
        },
      },
    );
    expect(raced).toEqual({ stalled: false, value: 'done' });
  });

  test('an aborted watch stops reading the process table, though its work never settles', async () => {
    let reads = 0;
    const controller = new AbortController();
    const guard = {
      activity: (): StepActivity => ({
        lastAt: realPerformanceNow(),
        pids: [],
        inFlight: 1,
      }),
    };
    void raceIdle(new Promise<never>(() => undefined), guard, 100, {
      waited: () => 0,
      signal: controller.signal,
      readCpu: async () => {
        reads += 1;
        return new Map();
      },
    });
    // real-clock: the watch ticks on real timers against realPerformanceNow; it must have read.
    await Bun.sleep(120);
    expect(reads).toBeGreaterThan(0);
    controller.abort();
    const at = reads;
    // real-clock: two of its ticks, on the clock it reads, with nothing read in them.
    await Bun.sleep(200);
    expect(reads).toBe(at);
  });
});

describe('the gate, end to end', () => {
  cpuRead(
    'x.verify.json’s idleTimeoutMs stops a quiet step by name, under its deadline',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'x-idle-'));
      try {
        await Bun.write(
          join(root, VERIFY_FLOOR_FILE),
          JSON.stringify({ steps: [], idleTimeoutMs: { unit: IDLE_MS } }),
        );
        const quiet: VerifyStep = {
          name: 'unit',
          summary: 'waits on a child that went quiet',
          run: async (ctx): Promise<StepOutcome> => {
            const ran = await ctx.runner(bun(QUIET), { cwd: root });
            return { ok: ran.ok, findings: [] };
          },
        };
        const result = await runVerify([quiet], { root, runner: exec });
        const step = result.steps?.[0];
        expect(step?.ok).toBe(false);
        expect(step?.findings.map((finding) => finding.code)).toEqual(['X_VERIFY_STEP_STALLED']);
        expect(step?.durationMs ?? Infinity).toBeLessThan(10_000);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    20_000,
  );
});

describe('the idle limit as a number', () => {
  test('x.verify.json names a step’s limit; every other step keeps the default', () => {
    expect(stepIdleMs('unit', { unit: 5_000 })).toBe(5_000);
    expect(stepIdleMs('live', { unit: 5_000 })).toBe(DEFAULT_IDLE_TIMEOUT_MS);
    expect(stepIdleMs('unit', undefined)).toBe(120_000);
  });
});
