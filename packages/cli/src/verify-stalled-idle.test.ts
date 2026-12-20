// The idle limit on real children: one that goes quiet is stopped by the deadline's kill and named
// with its last line; one that keeps printing, or works silently on a CPU, is left to finish.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive; the floor file is a real file in a real root.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { exec } from './exec';
import { guardStep } from './verify-deadline';
import { VERIFY_FLOOR_FILE } from './verify-floor';
import { runVerify } from './verify-run';
import { cpuSince, parseProcStat, parsePsTime, treeCpu } from './verify-stalled-cpu';
import { raceIdle, stalledOutcome } from './verify-stalled-idle';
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

describe('raceIdle, on real children', () => {
  test('a child that goes quiet is stopped as stalled, its last line named, nothing left', async () => {
    const guard = guardStep(exec, `idle-quiet-${crypto.randomUUID().slice(0, 8)}`);
    const started = performance.now();
    const raced = await raceIdle(guard.runner(bun(QUIET), { cwd: process.cwd() }), guard, IDLE_MS);
    expect(raced.stalled).toBe(true);
    // Within the limit and a few ticks, never the child's 20 s.
    expect(performance.now() - started).toBeLessThan(10_000);
    if (!raced.stalled) return;
    expect(raced.stall.lastLine).toBe('waiting on the socket');
    const pids = guard.activity().pids;
    const outcome = await stalledOutcome('unit', raced.stall, guard, 'x verify');
    expect(outcome.ok).toBe(false);
    const [finding] = outcome.findings;
    expect(finding?.code).toBe('X_VERIFY_STEP_STALLED');
    expect(finding?.cause).toContain('step "unit"');
    expect(finding?.cause).toContain('"waiting on the socket"');
    expect(finding?.fix).toContain('x verify --only unit --json');
    expect(finding?.fix).toContain('"idleTimeoutMs": { "unit": <milliseconds> }');
    expect(pids.length).toBe(1);
    for (const pid of pids) expect(alive(pid)).toBe(false);
  });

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

describe('the gate, end to end', () => {
  test('x.verify.json’s idleTimeoutMs stops a quiet step by name, under its deadline', async () => {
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
  }, 20_000);
});

describe('the idle limit as a number, and the CPU it reads', () => {
  test('x.verify.json names a step’s limit; every other step keeps the default', () => {
    expect(stepIdleMs('unit', { unit: 5_000 })).toBe(5_000);
    expect(stepIdleMs('live', { unit: 5_000 })).toBe(DEFAULT_IDLE_TIMEOUT_MS);
    expect(stepIdleMs('unit', undefined)).toBe(120_000);
  });

  test('procfs stat is read past the last parenthesis of comm', () => {
    const stat = '42 (a) b) c) S 7 42 42 0 -1 4194560 100 0 0 0 250 30 0 0 20 0 1 0 1 1 1';
    expect(parseProcStat(stat)).toEqual({ parent: 7, cpuMs: 2_800 });
    expect(parseProcStat('garbage')).toBeUndefined();
  });

  test('ps time is read in every shape GNU and BSD print', () => {
    expect(parsePsTime('00:00:03')).toBe(3_000);
    expect(parsePsTime('1:01.50')).toBe(61_500);
    expect(parsePsTime('1-00:00:00')).toBe(86_400_000);
    expect(parsePsTime('x')).toBeUndefined();
  });

  test('a tree is its roots and every descendant; a new process counts whole', () => {
    const table = new Map([
      [1, { parent: 0, cpuMs: 900 }],
      [10, { parent: 1, cpuMs: 5 }],
      [11, { parent: 10, cpuMs: 7 }],
      [12, { parent: 1, cpuMs: 100 }],
    ]);
    const tree = treeCpu([10], table);
    expect([...tree]).toEqual([
      [10, 5],
      [11, 7],
    ]);
    expect(cpuSince(new Map([[10, 2]]), tree)).toBe(10);
  });
});
