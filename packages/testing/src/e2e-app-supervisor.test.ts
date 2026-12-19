// The supervisor's operations over REAL child processes: a spawn reports its exit, an end is
// SIGTERM then SIGKILL within its graces, `killAll` reaps every app, and a malformed spawn is ignored.

import { describe, expect, test } from 'bun:test';
import { createSupervisor } from './e2e-app-supervisor';

const BUN = process.execPath;
const recorder = (): {
  readonly sent: Record<string, unknown>[];
  readonly send: (message: Record<string, unknown>) => void;
} => {
  const sent: Record<string, unknown>[] = [];
  return { sent, send: (message) => sent.push(message) };
};

async function untilSent(
  sent: readonly Record<string, unknown>[],
  op: string,
  id: number,
): Promise<Record<string, unknown>> {
  for (let look = 0; look < 400; look += 1) {
    const found = sent.find((message) => message['op'] === op && message['id'] === id);
    if (found !== undefined) return found;
    // real-clock: a real child process exits on the OS's clock, not the frozen one.
    await Bun.sleep(25);
  }
  return expect.unreachable(`no ${op} for app ${id} within 10 s`);
}

const spawnMessage = (id: number, script: string): Record<string, unknown> => ({
  op: 'spawn',
  id,
  command: [BUN, '-e', script],
  cwd: import.meta.dir,
  env: { PATH: process.env['PATH'] ?? '' },
});

describe('e2e app supervisor', () => {
  test('a spawned app that exits on its own is reported with its code', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send);
    await supervisor.handle(spawnMessage(1, 'process.exit(3)'));
    expect(await untilSent(sent, 'exited', 1)).toEqual({ op: 'exited', id: 1, code: 3 });
  });

  test('end stops an app that honours SIGTERM, within the term grace', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send);
    await supervisor.handle(spawnMessage(2, 'setInterval(() => {}, 1 << 30);'));
    await supervisor.handle({ op: 'end', id: 2, termGraceMs: 5_000, killGraceMs: 5_000 });
    expect(sent).toContainEqual({ op: 'ended', id: 2 });
    expect((await untilSent(sent, 'exited', 2))['code']).not.toBe(0);
  });

  test('end SIGKILLs an app that ignores SIGTERM, once the term grace is spent', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send);
    await supervisor.handle(
      spawnMessage(3, "process.on('SIGTERM', () => {}); setInterval(() => {}, 1 << 30);"),
    );
    // real-clock: the child must have installed its SIGTERM handler before the signal arrives.
    await Bun.sleep(300);
    await supervisor.handle({ op: 'end', id: 3, termGraceMs: 200, killGraceMs: 5_000 });
    expect(sent).toContainEqual({ op: 'ended', id: 3 });
    expect(await untilSent(sent, 'exited', 3)).toMatchObject({ op: 'exited', id: 3 });
  });

  test('ending an app it never spawned still answers, so the caller never waits', async () => {
    const { sent, send } = recorder();
    await createSupervisor(send).handle({ op: 'end', id: 9, termGraceMs: 10, killGraceMs: 10 });
    expect(sent).toEqual([{ op: 'ended', id: 9 }]);
  });

  test('killAll reaps every running app at once', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send);
    await supervisor.handle(spawnMessage(4, 'setInterval(() => {}, 1 << 30);'));
    await supervisor.handle(spawnMessage(5, 'setInterval(() => {}, 1 << 30);'));
    supervisor.killAll();
    await untilSent(sent, 'exited', 4);
    await untilSent(sent, 'exited', 5);
  });

  test('a spawn whose command is not a list of strings, and an unknown op, do nothing', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send);
    await supervisor.handle({ op: 'spawn', id: 6, command: 'bun -e 1', cwd: '.', env: {} });
    await supervisor.handle({ op: 'restart', id: 6 });
    await supervisor.handle('spawn');
    expect(sent).toEqual([]);
  });
});
