// Single responsibility: the test process's handle on the e2e app's processes, every one spawned
// through ONE supervisor (`e2e-app-supervisor.ts`) so a respawn inside a test is not a process
// `bun test` kills when some later test times out. The supervisor is spawned with the first app —
// in the e2e preload, before `bun test` starts counting — and ends with the last `close()`.

// why: Bun exposes no path API — the supervisor script is joined onto this module's directory.
import { join } from 'node:path';
import { drainMarked } from './e2e-app-process-output';

/** One app process, as the spawner reads it: whether it exited, and the bounded end. */
export interface AppProcess {
  /** `null` while it runs; `-1` when the OS refused to start it. */
  readonly exitCode: number | null;
  /** Why the OS refused to start it (`ENOENT: … posix_spawn`), else `undefined`. */
  failure(): string | undefined;
  /** SIGTERM, `termGraceMs`, SIGKILL, `killGraceMs`: resolves when it is gone or the budget is. */
  end(termGraceMs: number, killGraceMs: number): Promise<void>;
}

export interface AppSupervisor {
  spawn(
    command: readonly string[],
    cwd: string,
    env: Readonly<Record<string, string | undefined>>,
  ): AppProcess;
  /** End the supervisor, and with it any app still running. Idempotent. */
  close(): Promise<void>;
}

const SCRIPT = join(import.meta.dir, 'e2e-app-supervisor.ts');

/**
 * How long a reply may lag the work it reports: the IPC hop, never the app's own drain. A stop
 * waits for two — the end's, then the supervisor's own exit — so `E2E_APP_STOP_MS` counts both.
 */
export const SUPERVISOR_REPLY_MS = 2_000;

/** Its two pipes: an exit is final once the marker came down both (`e2e-app-process-output.ts`). */
const PIPES = 2;

const field = (message: unknown, key: string): unknown =>
  typeof message === 'object' && message !== null ? Reflect.get(message, key) : undefined;

/** `work`, or `ms` — whichever is first, with the timer cleared: nothing outlives the wait. */
const within = async (ms: number, work: Promise<unknown>): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

/** One app's exit, as the two halves of its report arrive: the IPC reply, and both pipes' marks. */
interface Exit {
  code?: number;
  error?: string | undefined;
  marks: number;
  /** Set once: the app's `exitCode` is published, and its output is all in. */
  final(code: number, error: string | undefined): void;
  /** A reply whose marks lag: published at `SUPERVISOR_REPLY_MS` whatever came. */
  lag?: ReturnType<typeof setTimeout> | undefined;
}

/**
 * The supervisor, and every app's output handed to `heard` as it is read. An app reads as exited
 * only once what it printed has been handed over: a port clash's last line is in the tail by then.
 */
export function startAppSupervisor(
  heard: (text: string) => void = () => undefined,
  /** The supervisor to run: a test's own drives the IPC reply and each pipe's mark apart. */
  script: string = SCRIPT,
): AppSupervisor {
  const exits = new Map<number, Exit>();
  const ended = new Map<number, () => void>();
  const stopped = new AbortController();
  const settle = (id: number): void => {
    const exit = exits.get(id);
    if (exit?.code === undefined || exit.marks < PIPES) return;
    clearTimeout(exit.lag);
    exits.delete(id);
    exit.final(exit.code, exit.error);
  };
  const supervisor = Bun.spawn([process.execPath, script], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    // Its deadline is the run's: `close()` aborts it, and the run's own end closes the channel.
    signal: stopped.signal,
    serialization: 'json',
    ipc(message) {
      const id = Number(field(message, 'id'));
      const op = field(message, 'op');
      const error = field(message, 'error');
      const exit = exits.get(id);
      if (op === 'exited' && exit !== undefined) {
        exit.code = Number(field(message, 'code') ?? -1);
        exit.error = typeof error === 'string' ? error : undefined;
        // A pipe that never carries the mark (closed early) delays the report, never strands it.
        exit.lag = setTimeout(() => {
          exit.marks = PIPES;
          settle(id);
        }, SUPERVISOR_REPLY_MS);
        settle(id);
      }
      if (op === 'ended') ended.get(id)?.();
    },
  });
  const marked = (id: number): void => {
    const exit = exits.get(id);
    if (exit === undefined) return;
    exit.marks += 1;
    settle(id);
  };
  // Drained from the start: a pipe nobody reads fills its buffer and blocks the app on its next
  // write — an app that "never got ready".
  for (const pipe of [supervisor.stdout, supervisor.stderr]) {
    void drainMarked(pipe, heard, marked).catch(() => undefined);
  }
  // A supervisor that died takes its apps with it: every one of them reads as exited.
  void supervisor.exited.then(() => {
    for (const [id, exit] of exits) {
      clearTimeout(exit.lag);
      exits.delete(id);
      exit.final(-1, exit.error ?? 'the e2e app supervisor exited');
    }
    for (const settleEnd of ended.values()) settleEnd();
  });
  let next = 0;
  return {
    spawn(command, cwd, env) {
      next += 1;
      const id = next;
      let exitCode: number | null = null;
      let failure: string | undefined;
      const gone = Promise.withResolvers<void>();
      exits.set(id, {
        marks: 0,
        final: (code, error) => {
          exitCode = code;
          failure = error;
          gone.resolve();
        },
      });
      const defined: Record<string, string> = {};
      for (const [key, value] of Object.entries(env)) if (value !== undefined) defined[key] = value;
      supervisor.send({ op: 'spawn', id, command: [...command], cwd, env: defined });
      // ONE end per app, shared: a `stop()` during a `restart()`'s end took over its reply slot,
      // and the restart waited out the whole budget, then respawned through a closed supervisor.
      let ending: Promise<void> | undefined;
      return {
        get exitCode() {
          return exitCode;
        },
        failure: () => failure,
        end(termGraceMs, killGraceMs) {
          if (exitCode !== null) return Promise.resolve();
          ending ??= (async () => {
            const done = new Promise<void>((resolve) => ended.set(id, resolve));
            supervisor.send({ op: 'end', id, termGraceMs, killGraceMs });
            // Its output too: what an app printed as it died is in the tail once this resolves.
            await within(
              termGraceMs + killGraceMs + SUPERVISOR_REPLY_MS,
              Promise.all([done, gone.promise]),
            );
            ended.delete(id);
          })();
          return ending;
        },
      };
    },
    async close() {
      if (stopped.signal.aborted) return;
      stopped.abort();
      await within(SUPERVISOR_REPLY_MS, supervisor.exited);
    },
  };
}
