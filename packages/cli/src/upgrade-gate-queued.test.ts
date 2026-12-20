// A hop's gate that never left the machine queue is told apart from one that answered garbage, and
// a gate waiting in the queue says so on the hop's stderr while it waits (#1768).

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory or recursive-remove primitive.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import type { ExecResult, Runner } from './exec';
import { waitLine } from './heavy';
import type { LedgerWait } from './heavy-ledger';
import { runHopGate } from './upgrade-gate';
import { GATE_QUEUED_CODE, heavyRelay, queuedGate } from './upgrade-gate-queued';

const WAIT: LedgerWait = {
  needMb: 2048,
  position: 2,
  queued: 3,
  usedMb: 7000,
  capacityMb: 8192,
  holds: [{ label: 'typecheck', cwd: '/srv/other', mb: 6000, at: 0, pid: 1 }],
};

const ran = (stderr: string, code: number, stdout = ''): ExecResult => ({
  command: ['bun', 'node_modules/@ultimat3/cli/src/bin.ts', 'verify', '--json'],
  code,
  ok: code === 0,
  stdout,
  stderr,
  durationMs: 1,
});

const waiting = waitLine('typecheck', WAIT, 0);

describe('unit · queuedGate', () => {
  test('a gate killed while it waited in the queue is the queued outcome, with the queue state', () => {
    const finding = queuedGate(ran(`${waiting}\n${waiting}\n`, 143));
    expect(finding?.code).toBe(GATE_QUEUED_CODE);
    expect(finding?.cause).toContain('exited 143');
    expect(finding?.cause).toContain('position 2 of 3');
    expect(finding?.cause).toContain('0 step(s) had finished');
    expect(finding?.fix).toStartWith('x heavy status --json');
  });

  test('a queue wait that expired is the queued outcome too', () => {
    const expired = 'X_HEAVY_WAIT_EXPIRED: "verify" was not admitted within --max-wait 60s';
    expect(queuedGate(ran(`${waiting}\n${expired}\n`, 1))?.code).toBe(GATE_QUEUED_CODE);
  });

  test('the steps that finished before the kill are counted', () => {
    const steps = `${JSON.stringify({ step: 'filesize', ok: true, ms: 3 })}\n`;
    expect(queuedGate(ran(`${steps}${waiting}\n`, 143))?.cause).toContain('1 step(s) had finished');
  });

  test('a wait followed by a finished step was admitted: a later kill is not the queued outcome', () => {
    const step = JSON.stringify({ step: 'typecheck', ok: true, ms: 9 });
    expect(queuedGate(ran(`${waiting}\n${step}\n`, 143))).toBeUndefined();
  });

  test('the fix re-runs the very gate that was queued, its own arguments included', () => {
    const only = {
      ...ran(`${waiting}\n`, 143),
      command: [
        '/bin/bun',
        '/app/node_modules/@ultimat3/cli/src/bin.ts',
        'verify',
        '--only',
        'unit,lint',
        '--json',
      ],
    };
    const fix = queuedGate(only)?.fix ?? '';
    expect(fix).toContain(
      'bun node_modules/@ultimat3/cli/src/bin.ts verify --only unit,lint --json',
    );
    expect(fix).not.toContain('x upgrade --only');
  });

  test('output with no queue wait in it is not the queued outcome: it stays unreadable', () => {
    expect(queuedGate(ran('TypeError: boom\n', 143))).toBeUndefined();
  });

  test('a wait the gate got past, then exited normally, is not the queued outcome', () => {
    expect(queuedGate(ran(`${waiting}\n`, 1))).toBeUndefined();
  });
});

describe('unit · heavyRelay', () => {
  test('relays each whole queue line on the hop stderr, and nothing else', () => {
    const said: string[] = [];
    const observe = heavyRelay((line) => said.push(line));
    const [head, tail] = [waiting.slice(0, 10), waiting.slice(10)];
    observe('stderr', `{"step":"lint","ok":true,"ms":1}\n${head}`);
    expect(said).toEqual([]);
    observe('stderr', `${tail}\n`);
    observe('stdout', `${waiting}\n`);
    expect(said).toEqual([waiting]);
  });
});

describe('unit · runHopGate, a gate killed in the queue', () => {
  test('reports the queued outcome, never X_UPGRADE_GATE_UNREADABLE, and relays the wait', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-upgrade-gate-queued-'));
    try {
      const runner: Runner = async (command, options) => {
        if (command.slice(2).join(' ') !== 'verify --json') {
          return { ...ran('', 0, JSON.stringify({ ok: true })), command };
        }
        options.onOutput?.('stderr', `${waiting}\n`);
        return { ...ran(`${waiting}\n`, 143), command };
      };
      const said: string[] = [];
      const gate = await runHopGate({
        runner,
        root,
        onStage: () => undefined,
        say: (line) => said.push(line),
      });
      expect(gate.verify.ok).toBe(false);
      expect(gate.verify.findings.map((finding) => finding.code)).toEqual([GATE_QUEUED_CODE]);
      expect(said).toEqual([waiting]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
