// Single responsibility: the test process's handle on the e2e app's processes, every one spawned
// through ONE supervisor (`e2e-app-supervisor.ts`) so a respawn inside a test is not a process
// `bun test` kills when some later test times out. The supervisor is spawned with the first app —
// in the e2e preload, before `bun test` starts counting — and ends with the last `close()`.

// why: Bun exposes no path API — the supervisor script is joined onto this module's directory.
import { join } from 'node:path';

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
  /** Every app's stdout and stderr, in order: the supervisor's own, which they inherit. */
  readonly output: readonly ReadableStream<Uint8Array>[];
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

const field = (message: unknown, key: string): unknown =>
  typeof message === 'object' && message !== null ? Reflect.get(message, key) : undefined;

const within = (ms: number, work: Promise<unknown>): Promise<unknown> =>
  Promise.race([work, Bun.sleep(ms)]);

export function startAppSupervisor(): AppSupervisor {
  const exited = new Map<number, (code: number, error: string | undefined) => void>();
  const ended = new Map<number, () => void>();
  const stopped = new AbortController();
  const supervisor = Bun.spawn([process.execPath, SCRIPT], {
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
      if (op === 'exited') {
        exited.get(id)?.(
          Number(field(message, 'code') ?? -1),
          typeof error === 'string' ? error : undefined,
        );
      }
      if (op === 'ended') ended.get(id)?.();
    },
  });
  // A supervisor that died takes its apps with it: every one of them reads as exited.
  void supervisor.exited.then(() => {
    for (const settle of exited.values()) settle(-1, 'the e2e app supervisor exited');
    for (const settle of ended.values()) settle();
  });
  let next = 0;
  return {
    output: [supervisor.stdout, supervisor.stderr],
    spawn(command, cwd, env) {
      next += 1;
      const id = next;
      let exitCode: number | null = null;
      let failure: string | undefined;
      exited.set(id, (code, error) => {
        exitCode = code;
        failure = error;
        exited.delete(id);
      });
      const defined: Record<string, string> = {};
      for (const [key, value] of Object.entries(env)) if (value !== undefined) defined[key] = value;
      supervisor.send({ op: 'spawn', id, command: [...command], cwd, env: defined });
      return {
        get exitCode() {
          return exitCode;
        },
        failure: () => failure,
        async end(termGraceMs, killGraceMs) {
          if (exitCode !== null) return;
          const done = new Promise<void>((resolve) => ended.set(id, resolve));
          supervisor.send({ op: 'end', id, termGraceMs, killGraceMs });
          await within(termGraceMs + killGraceMs + SUPERVISOR_REPLY_MS, done);
          ended.delete(id);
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
