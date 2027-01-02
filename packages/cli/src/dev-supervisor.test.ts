// Which `x` invocations are supervised, the child argv they run, and the respawn loop — with a
// fake child, so no process is started. The real two-process restart is
// `cmd-dev-restart.live.test.ts`.

import { describe, expect, jest, test } from 'bun:test';
import { bindFreePorts, tempTree } from '@ultimat3/testing';
import { DEV_SUPERVISOR_PID_ENV } from './dev-child-watch';
import { writeLock, writtenLock } from './dev-lock-file';
import { DEV_PORT_TAKEN_EXIT_CODE, PORT_PICKED } from './dev-port-taken';
import type { DevChild } from './dev-supervisor';
import {
  childRestart,
  DEV_CHILD_ENV,
  DEV_RESTART_EXIT_CODE,
  devSupervision,
  freeDevPort,
  PORT_TRIES,
  restartFinding,
  restartReason,
  stopChild,
  superviseDev,
} from './dev-supervisor';
import { settled } from './dev-turns-fixture';
import { DEV_BINDING } from './web-binding';

describe('unit · devSupervision', () => {
  test('`x dev` is supervised with its argv as typed', () => {
    expect(devSupervision(['dev', '--port', '3001'], {})).toEqual({
      argv: ['dev', '--port', '3001'],
    });
  });

  test('`--port 0` stays as typed: the loop that can pick again is the one that picks', () => {
    const argv = ['dev', '--port', '0', '--json'];
    expect(devSupervision(argv, {})?.argv).toEqual(argv);
  });

  test('never the child, `--once`, `--help`, another command, or an argv the parse refuses', () => {
    expect(devSupervision(['dev'], { [DEV_CHILD_ENV]: '1' })).toBeUndefined();
    expect(devSupervision(['dev'], { [DEV_CHILD_ENV]: PORT_PICKED })).toBeUndefined();
    expect(devSupervision(['dev', '--once'], {})).toBeUndefined();
    expect(devSupervision(['dev', '--help'], {})).toBeUndefined();
    expect(devSupervision(['build'], {})).toBeUndefined();
    expect(devSupervision(['dev', '--bogus'], {})).toBeUndefined();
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

  // Another `x dev` is on ONE of these, and a probe of the other reads "free".
  test.each(['127.0.0.1', '::1'])('a neighbour somebody has on %s is taken', (hostname) => {
    const other = Bun.serve({ hostname, port: 0, fetch: () => new Response() });
    try {
      const candidates = [(other.port ?? 0) - 1];
      const picked = freeDevPort(() => candidates.shift() ?? 1);
      expect(picked).not.toBe((other.port ?? 0) - 1);
    } finally {
      other.stop(true);
    }
  });

  // A try and never a promise: another process may take either one before it is bound here, as before
  // the child binds it in `superviseDev`. A lost one is asked for again, there and here.
  test('a real call answers a port whose neighbour binds', async () => {
    const port = await bindFreePorts(() => {
      const picked = freeDevPort();
      for (const each of [picked, picked + 1]) {
        const { hostname } = DEV_BINDING;
        Bun.serve({ hostname, port: each, fetch: () => new Response() }).stop(true);
      }
      return picked;
    });
    expect(port).toBeGreaterThan(0);
  });
});

describe('unit · superviseDev picks the port of `--port 0`', () => {
  /** The `--port` and the kind of every child, over children that exit with `codes`. */
  const run = async (
    argv: readonly string[],
    codes: readonly number[],
    env: Readonly<Record<string, string>> = {},
  ) => {
    const { spawned, spawn } = fakeChildren(codes);
    let last = 4000;
    const pickPort = (): number => {
      last += 2;
      return last;
    };
    // A restart is asked for by a child that came up.
    const booting: typeof spawn = (command, childEnv) => {
      const booted = codes[spawned.length] === DEV_RESTART_EXIT_CODE;
      return { ...spawn(command, childEnv), booted: () => booted };
    };
    const code = await superviseDev({ bin: '/b', argv, env, spawn: booting, pickPort });
    const children = spawned.map(({ command, env: childEnv }) => [
      ...command.slice(2),
      childEnv[DEV_CHILD_ENV],
    ]);
    return { code, children };
  };

  test('a port taken before the child bound it is another pick, in every spelling of 0', async () => {
    const codes = [DEV_PORT_TAKEN_EXIT_CODE, DEV_PORT_TAKEN_EXIT_CODE, 0];
    const expected = {
      code: 0,
      children: [4002, 4004, 4006].map((port) => ['dev', '--port', String(port), PORT_PICKED]),
    };
    expect(await run(['dev', '--port', '0'], codes)).toEqual(expected);
    expect(await run(['dev', '--port=0'], codes)).toEqual(expected);
    expect(await run(['dev'], codes, { PORT: '0' })).toEqual(expected);
  });

  test('every child after the one that came up binds its port, and is refused like a typed one', async () => {
    const { code, children } = await run(
      ['dev', '--port', '0'],
      [DEV_PORT_TAKEN_EXIT_CODE, DEV_RESTART_EXIT_CODE, DEV_RESTART_EXIT_CODE, 1],
    );
    expect(code).toBe(1);
    expect(children).toEqual([
      ['dev', '--port', '4002', PORT_PICKED],
      ['dev', '--port', '4004', PORT_PICKED],
      ['dev', '--port', '4004', '1'],
      ['dev', '--port', '4004', '1'],
    ]);
  });

  test('a typed port is never moved', async () => {
    const { code, children } = await run(['dev', '--port', '3001'], [DEV_PORT_TAKEN_EXIT_CODE, 0]);
    expect(code).toBe(DEV_PORT_TAKEN_EXIT_CODE);
    expect(children).toEqual([['dev', '--port', '3001', '1']]);
  });

  test('the tries are bounded, and the last child prints its refusal itself', async () => {
    const { code, children } = await run(
      ['dev', '--port', '0'],
      [...Array<number>(PORT_TRIES - 1).fill(DEV_PORT_TAKEN_EXIT_CODE), 1],
    );
    expect(code).toBe(1);
    expect(children).toHaveLength(PORT_TRIES);
    expect(children.map((child) => child.at(-1))).toEqual([
      ...Array<string>(PORT_TRIES - 1).fill(PORT_PICKED),
      '1',
    ]);
  });

  test('a stop that met the lost port ends x dev cleanly, and nothing is started again', async () => {
    let spawned = 0;
    const code = await superviseDev({
      bin: '/b',
      argv: ['dev', '--port', '0'],
      env: {},
      pickPort: () => 4002,
      spawn: () => {
        spawned += 1;
        const { promise, resolve } = Promise.withResolvers<number>();
        queueMicrotask(() => process.emit('SIGINT', 'SIGINT'));
        return { exited: promise, kill: () => resolve(DEV_PORT_TAKEN_EXIT_CODE) };
      },
    });
    expect([code, spawned]).toEqual([0, 1]);
  });
});

describe('unit · superviseDev gives back the lock it was left', () => {
  const holding = async (dir: string, pid: number): Promise<void> =>
    writeLock(dir, { pid, port: 4002, url: 'http://localhost:4002', startedAt: '', started: 's' });

  /** Children that exit with `codes`, each having said where its lock is; `before` the last ends. */
  const run = async (dir: string, codes: readonly number[], before: () => Promise<void>) => {
    let at = -1;
    return superviseDev({
      bin: '/b',
      argv: ['dev', '--port', '0'],
      env: {},
      pickPort: () => 4002,
      spawn: () => {
        at += 1;
        const code = codes[at] ?? 0;
        const exited = at < codes.length - 1 ? Promise.resolve(code) : before().then(() => code);
        return { exited, kill: () => undefined, booted: () => false, stateDir: () => dir };
      },
    });
  };

  // A Ctrl-C into the second child, and five picks lost: the lock stayed, naming a dead supervisor.
  test('a child that never took it leaves none behind', async () => {
    await using tree = tempTree('x-dev-supervisor-lock-');
    const taken = DEV_PORT_TAKEN_EXIT_CODE;
    expect(await run(tree.path, [taken, 130], () => holding(tree.path, process.pid))).toBe(130);
    expect(writtenLock(tree.path)).toBeUndefined();
  });

  test('one another process has taken since is never deleted', async () => {
    await using tree = tempTree('x-dev-supervisor-lock-');
    await run(tree.path, [DEV_PORT_TAKEN_EXIT_CODE, 0], () => holding(tree.path, process.ppid));
    expect(writtenLock(tree.path)?.pid).toBe(process.ppid);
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
    expect(await run(['dev', '--role', 'up'])).toEqual([1, 0]);
    expect(await run(['dev', '--role', 'refused'])).toEqual([1, 1]);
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
