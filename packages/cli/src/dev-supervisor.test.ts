// Which `x` invocations are supervised, the child argv they run, and the respawn loop — with a
// fake child, so no process is started. The real two-process restart is
// `cmd-dev-restart.live.test.ts`.

import { describe, expect, jest, test } from 'bun:test';
import { tempTree } from '@ultimat3/testing';
import { DEV_SUPERVISOR_PID_ENV } from './dev-child-watch';
import type { DevChild } from './dev-supervisor';
import {
  childRestart,
  DEV_CHILD_ENV,
  DEV_RESTART_EXIT_CODE,
  devSupervision,
  freeDevPort,
  restartFinding,
  restartReason,
  stopChild,
  superviseDev,
} from './dev-supervisor';
import { settled } from './dev-turns-fixture';

const pick = (): number => 4242;

describe('unit · devSupervision', () => {
  test('`x dev` is supervised with its argv as typed', () => {
    expect(devSupervision(['dev', '--port', '3001'], {}, pick)).toEqual({
      argv: ['dev', '--port', '3001'],
    });
  });

  test('`--port 0` is pinned to one free port, so a restarted child binds the same one', () => {
    expect(devSupervision(['dev', '--port', '0', '--json'], {}, pick)?.argv).toEqual([
      'dev',
      '--json',
      '--port',
      '4242',
    ]);
    expect(devSupervision(['dev', '--port=0'], {}, pick)?.argv).toEqual(['dev', '--port', '4242']);
    expect(devSupervision(['dev'], { PORT: '0' }, pick)?.argv).toEqual(['dev', '--port', '4242']);
  });

  test('never the child, `--once`, `--help`, another command, or an argv the parse refuses', () => {
    expect(devSupervision(['dev'], { [DEV_CHILD_ENV]: '1' }, pick)).toBeUndefined();
    expect(devSupervision(['dev', '--once'], {}, pick)).toBeUndefined();
    expect(devSupervision(['dev', '--help'], {}, pick)).toBeUndefined();
    expect(devSupervision(['build'], {}, pick)).toBeUndefined();
    expect(devSupervision(['dev', '--bogus'], {}, pick)).toBeUndefined();
  });
});

const fakeChildren = (codes: readonly number[]) => {
  const spawned: { command: readonly string[]; env: Record<string, string | undefined> }[] = [];
  const spawn = (command: readonly string[], env: Record<string, string | undefined>): DevChild => {
    spawned.push({ command, env });
    const code = codes[spawned.length - 1] ?? 0;
    return { exited: Promise.resolve(code), kill: () => undefined };
  };
  return { spawned, spawn };
};

describe('unit · freeDevPort picks a free PAIR', () => {
  test('a candidate whose neighbour is taken is skipped: x dev binds port and port + 1', () => {
    const candidates = [20_904, 31_000];
    const taken = new Set([20_905]);
    expect(
      freeDevPort(
        () => candidates.shift() ?? 0,
        (port) => !taken.has(port),
      ),
    ).toBe(31_000);
  });

  test('the top of the range is never a candidate: its neighbour is not a port', () => {
    const candidates = [65_535, 40_000];
    expect(
      freeDevPort(
        () => candidates.shift() ?? 0,
        () => true,
      ),
    ).toBe(40_000);
  });

  test('a real call answers a port whose neighbour binds', () => {
    const port = freeDevPort();
    expect(port).toBeGreaterThan(0);
    const pair = Bun.serve({ port: port + 1, fetch: () => new Response() });
    pair.stop(true);
  });
});

describe('unit · superviseDev', () => {
  test('a restart exit boots the next child with the same argv; any other code is the answer', async () => {
    const { spawned, spawn } = fakeChildren([DEV_RESTART_EXIT_CODE, DEV_RESTART_EXIT_CODE, 3]);
    const code = await superviseDev({
      bin: '/x/bin.ts',
      argv: ['dev', '--port', '1'],
      env: {},
      spawn,
    });
    expect(code).toBe(3);
    expect(spawned).toHaveLength(3);
    expect(spawned[2]?.command.slice(1)).toEqual(['/x/bin.ts', 'dev', '--port', '1']);
    expect(spawned.every((child) => child.env[DEV_CHILD_ENV] === '1')).toBe(true);
  });

  // A syntax error in `app.config.ts`, saved under a running `x dev`: the child that read it could
  // not boot, and `x dev` ended with it, so the save that repaired the file reached nobody.
  test('a child a save could not boot is waited out: the next save boots another', async () => {
    const { spawned, spawn } = fakeChildren([DEV_RESTART_EXIT_CODE, 1, 1, 0]);
    let saves = 0;
    const nextSave = async (): Promise<boolean> => {
      saves += 1;
      return true;
    };
    const code = await superviseDev({ bin: '/x/bin.ts', argv: ['dev'], env: {}, spawn, nextSave });
    expect([code, spawned.length, saves]).toEqual([0, 4, 2]);
  });

  test('the first boot failing, a crash code, and a root that is gone all end x dev', async () => {
    const run = async (codes: readonly number[], again = true) => {
      const { spawned, spawn } = fakeChildren(codes);
      const nextSave = async (): Promise<boolean> => again;
      const code = await superviseDev({ bin: '/b', argv: ['dev'], env: {}, spawn, nextSave });
      return [code, spawned.length];
    };
    expect(await run([1, 0])).toEqual([1, 1]);
    expect(await run([DEV_RESTART_EXIT_CODE, 137, 0])).toEqual([137, 2]);
    expect(await run([DEV_RESTART_EXIT_CODE, 1, 0], false)).toEqual([1, 2]);
  });

  // Real processes: that a child came up is said over IPC, and only by one that did.
  test('a restarted child that came up and then crashed is the answer, never a wait', async () => {
    const run = async (argv: readonly string[]) => {
      await using tree = tempTree('x-dev-supervisor-');
      await Bun.write(
        `${tree.path}/bin.ts`,
        `import { childRestart } from ${JSON.stringify(`${import.meta.dir}/dev-supervisor.ts`)};
const turn = Bun.file(import.meta.dir + '/turn');
const first = !(await turn.exists());
await Bun.write(turn, '1');
if (first) process.exit(${String(DEV_RESTART_EXIT_CODE)});
if (Bun.argv.includes('up')) childRestart(import.meta.dir, Bun.env).adopt(null);
JSON.parse('uncaught');
`,
      );
      let waits = 0;
      const nextSave = async (): Promise<boolean> => {
        waits += 1;
        return false;
      };
      const input = { bin: `${tree.path}/bin.ts`, argv, env: Bun.env, nextSave };
      return [await superviseDev(input), waits];
    };
    expect(await run(['up'])).toEqual([1, 0]);
    expect(await run(['refused'])).toEqual([1, 1]);
  }, 20_000);

  test('its signal handlers are removed once the last child exits', async () => {
    const before = process.listenerCount('SIGINT');
    const { spawn } = fakeChildren([0]);
    await superviseDev({ bin: '/x/bin.ts', argv: ['dev'], env: {}, spawn });
    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});

describe('unit · the restart line and finding', () => {
  const pins = [
    { changed: '/app/apps/web/app/greet/service.ts', pinned: '/app/apps/web/app/greet/queries.ts' },
    { changed: '/app/apps/web/app/notes/entity.ts', pinned: '/app/apps/web/app/notes/entity.ts' },
  ];

  test('names each save under the module that holds it, root-relative', () => {
    expect(restartReason('/app', pins)).toBe(
      'apps/web/app/greet/service.ts under apps/web/app/greet/queries.ts, apps/web/app/notes/entity.ts',
    );
  });

  test('unsupervised, it is X_DEV_RESTART_REQUIRED at the first pinned module', () => {
    const finding = restartFinding('/app', pins);
    expect(finding.code).toBe('X_DEV_RESTART_REQUIRED');
    expect(finding.at).toBe('apps/web/app/greet/queries.ts');
    expect(finding.fix).toStartWith('x stop --json && x dev   # restart it');
  });
});

describe('unit · childRestart', () => {
  test('only a supervised child restarts; anything else keeps the /_x finding', () => {
    const plain = childRestart('/app', {});
    expect(plain.options.onRestart).toBeUndefined();
    // Never exits a process nothing supervises, whatever the hold hands it.
    plain.exit(0);
    expect(childRestart('/app', { [DEV_CHILD_ENV]: '1' }).options.onRestart).toBeFunction();
  });

  // Issue #677: the restart retires the worker this child booted before anything drains, and a
  // second save landing while it waits joins that restart rather than starting another.
  test('a restart retires the adopted worker, once however many saves land', () => {
    const retired: unknown[] = [];
    const restart = childRestart('/app', { [DEV_CHILD_ENV]: '1' }, undefined, (worker) => {
      retired.push(worker);
      return new Promise<void>(() => undefined);
    });
    const worker = { stats: () => Promise.reject(), stop: () => Promise.resolve() };
    restart.adopt(worker);
    restart.options.onRestart?.([], 'restarting: a test save');
    restart.options.onRestart?.([], 'restarting: a test save');
    expect(retired).toEqual([worker]);
  });
});

// `x stop` SIGTERMs the child; a save landing during that drain asked for a restart, the child
// exited DEV_RESTART_EXIT_CODE and the supervisor respawned it — `x stop` said stopped and the next
// `x dev` was X_DEV_ALREADY_RUNNING. A stop the child was told about wins over a later save.
describe('unit · childRestart · a stop is never turned into a restart', () => {
  const supervised = { [DEV_CHILD_ENV]: '1', [DEV_SUPERVISOR_PID_ENV]: '4242' };
  const exitsOf = (body: (exit: (code: number) => void) => void): readonly number[] => {
    const exits: number[] = [];
    const real = process.exit;
    process.exit = ((code?: number) => {
      exits.push(code ?? 0);
    }) as typeof process.exit;
    try {
      body((code) => process.exit(code));
    } finally {
      process.exit = real;
    }
    return exits;
  };

  /** `up`: the child came up, which a save needs. `signalled`: when the stop came, if one did. */
  const run = (
    signalled: 'before the save' | 'after it' | undefined,
    up = true,
  ): { exits: readonly number[]; retired: number; restarting: boolean } => {
    let gone: ((why: 'supervisor' | 'root' | 'signal') => void) | undefined;
    let retired = 0;
    const restart = childRestart(
      '/app',
      supervised,
      (_root, _env, onGone) => {
        gone = onGone;
        return { stopping: () => undefined };
      },
      () => {
        retired += 1;
        return new Promise<void>(() => undefined);
      },
    );
    if (up) restart.adopt(null);
    if (signalled === 'before the save') gone?.('signal');
    if (up) restart.options.onRestart?.([], 'restarting: a test save');
    if (signalled === 'after it') gone?.('signal');
    const exits = exitsOf(() => restart.exit(143));
    return { exits, retired, restarting: restart.restarting() };
  };

  test('a save alone restarts: the exit answers DEV_RESTART_EXIT_CODE', () => {
    const exits = [DEV_RESTART_EXIT_CODE];
    expect(run(undefined)).toEqual({ exits, retired: 1, restarting: true });
  });

  test('a save during a signalled stop does not: no restart exit, no retire', () => {
    expect(run('before the save')).toEqual({ exits: [], retired: 0, restarting: false });
  });

  test('a stop that comes while the restart drains ends it: no restart exit', () => {
    expect(run('after it')).toEqual({ exits: [], retired: 1, restarting: false });
  });

  test('a stop during the boot exits with the drain`s code, not with the boot it broke', () => {
    expect(run('before the save', false)).toEqual({ exits: [143], retired: 0, restarting: false });
  });
});

describe('unit · stopChild', () => {
  const child = (send?: (message: unknown) => void) => {
    const killed: string[] = [];
    const sent: unknown[] = [];
    return {
      killed,
      sent,
      child: {
        exited: new Promise<number>(() => undefined),
        kill: (signal: string) => killed.push(signal),
        ...(send === undefined
          ? {}
          : {
              send: (message: unknown) => {
                send(message);
                sent.push(message);
              },
            }),
      },
    };
  };

  test('a stop is a drain message over IPC, never a signal — on Windows a signal kills outright', () => {
    const one = child(() => undefined);
    stopChild(one.child, 'SIGTERM');
    expect(one.sent).toEqual([{ type: 'x-dev-drain', signal: 'SIGTERM' }]);
    expect(one.killed).toEqual([]);
  });

  test('a child that does not listen yet is signalled at once: it drops the message', () => {
    const loading = child(() => undefined);
    stopChild({ ...loading.child, listening: () => false }, 'SIGTERM');
    expect([loading.sent, loading.killed]).toEqual([[], ['SIGTERM']]);
    stopChild({ ...loading.child, listening: () => true }, 'SIGTERM');
    expect(loading.killed).toEqual(['SIGTERM']);
    expect(loading.sent).toHaveLength(1);
  });

  test('no channel, or a closed one, falls back to the signal', () => {
    const none = child();
    stopChild(none.child, 'SIGINT');
    expect(none.killed).toEqual(['SIGINT']);
    // Input, not a verdict: the error a closed channel's `send` raises.
    const closedChannel = new TypeError('channel closed');
    const closed = child(() => {
      throw closedChannel;
    });
    stopChild(closed.child, 'SIGTERM');
    expect(closed.killed).toEqual(['SIGTERM']);
  });

  test('a message nobody acted on is followed by the signal once the bound has passed', () => {
    jest.useFakeTimers();
    try {
      const booting = child(() => undefined);
      stopChild(booting.child, 'SIGTERM', 5_000);
      jest.advanceTimersByTime(4_999);
      expect(booting.killed).toEqual([]);
      jest.advanceTimersByTime(1);
      expect(booting.killed).toEqual(['SIGTERM']);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a child that exits within the bound is never signalled after it', async () => {
    jest.useFakeTimers();
    try {
      const killed: string[] = [];
      let exit = (_code: number): void => undefined;
      const exited = new Promise<number>((resolve) => {
        exit = resolve;
      });
      stopChild(
        { exited, kill: (signal) => killed.push(signal), send: () => undefined },
        'SIGTERM',
        50,
      );
      exit(0);
      // The exit's `then` clears the fallback: every chained job runs before the clock moves.
      await settled();
      jest.advanceTimersByTime(1_000);
      expect(killed).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });
});
