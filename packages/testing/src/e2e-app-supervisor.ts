// Single responsibility: the process that OWNS the e2e app, run as `bun e2e-app-supervisor.ts`.
// `bun test` kills every process spawned after its preloads when ANY test times out, so an app a
// deploy respawned inside a test died at the next timeout. Spawned once from the e2e preload, this
// process is not on that list, and neither are the apps it spawns.
//
// Over IPC (`e2e-app-process.ts` is the other side):
//   in   { op: 'spawn', id, command, cwd, env }   ·   { op: 'end', id, termGraceMs, killGraceMs }
//   out  { op: 'exited', id, code, error? }       ·   { op: 'ended', id }
// A spawn the OS refuses (no such root) is `exited` at once with `code: -1` and its `error`.
// The app's output is this process's own stdout and stderr, inherited. When the test process goes
// away (the IPC channel closes), the app is killed with it: nothing outlives the run.

import { exitMark } from './e2e-app-process-output';

interface Running {
  readonly app: Bun.Subprocess;
  readonly abort: AbortController;
}

/** The supervisor's state and its two operations, apart from the process it runs in. */
export interface Supervisor {
  /** One IPC message: `spawn` or `end`; anything else is ignored. */
  readonly handle: (message: unknown) => Promise<void>;
  /** Every app, SIGKILLed at once: the test process is gone. */
  readonly killAll: () => void;
  /** How many apps it still holds: one that exited, on its own or told to, is forgotten. */
  readonly running: () => number;
}

const field = (message: unknown, key: string): unknown =>
  typeof message === 'object' && message !== null ? Reflect.get(message, key) : undefined;

const strings = (value: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (typeof value !== 'object' || value === null) return out;
  for (const [key, entry] of Object.entries(value)) if (typeof entry === 'string') out[key] = entry;
  return out;
};

/** Whether `work` finished inside `ms`; the timer is cleared either way, so no wait outlives it. */
const within = async (ms: number, work: Promise<unknown>): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * `send` is the IPC channel's: `process.send` in the supervisor process, a recorder in a test.
 * `mark` writes app `id`'s exit marker into both output pipes (`e2e-app-process-output.ts`), BEFORE
 * its `exited` is sent: behind every byte the app wrote, so the parent's tail is whole by then.
 */
export function createSupervisor(
  send: (message: Record<string, unknown>) => void,
  mark: (id: number) => void = () => undefined,
): Supervisor {
  const apps = new Map<number, Running>();
  const exited = (message: Record<string, unknown> & { readonly id: number }): void => {
    mark(message.id);
    send({ op: 'exited', ...message });
  };

  function spawn(message: unknown): void {
    const id = Number(field(message, 'id'));
    const command = field(message, 'command');
    if (!Array.isArray(command) || !command.every((part) => typeof part === 'string')) return;
    const abort = new AbortController();
    let app: Bun.Subprocess;
    try {
      // A server runs until it is told to end: its deadline is that abort, never a fixed timeout.
      app = Bun.spawn(command, {
        cwd: String(field(message, 'cwd')),
        env: strings(field(message, 'env')),
        stdin: 'ignore',
        stdout: 'inherit',
        stderr: 'inherit',
        signal: abort.signal,
      });
    } catch (error) {
      // Refused before it ran: thrown out of here it took the whole supervisor down, and the
      // parent read a silent exit as an app that "never answered /readyz".
      exited({ id, code: -1, error: String(error) });
      return;
    }
    apps.set(id, { app, abort });
    void app.exited.then((code) => {
      apps.delete(id);
      exited({ id, code });
    });
  }

  /** SIGTERM, the grace, then SIGKILL and its grace: bounded, then told either way. */
  async function end(message: unknown): Promise<void> {
    const id = Number(field(message, 'id'));
    const running = apps.get(id);
    if (running !== undefined) {
      running.app.kill('SIGTERM');
      if (!(await within(Number(field(message, 'termGraceMs')), running.app.exited))) {
        running.app.kill('SIGKILL');
        await within(Number(field(message, 'killGraceMs')), running.app.exited);
      }
      apps.delete(id);
    }
    send({ op: 'ended', id });
  }

  return {
    handle: async (message) => {
      const op = field(message, 'op');
      if (op === 'spawn') spawn(message);
      else if (op === 'end') await end(message);
    },
    running: () => apps.size,
    killAll: () => {
      for (const { app, abort } of apps.values()) {
        app.kill('SIGKILL');
        abort.abort();
      }
    },
  };
}

if (import.meta.main) {
  const supervisor = createSupervisor(
    (message) => {
      process.send?.(message);
    },
    (id) => {
      process.stdout.write(exitMark(id));
      process.stderr.write(exitMark(id));
    },
  );
  process.on('message', (message: unknown) => {
    void supervisor.handle(message);
  });
  // The test process is gone, or was told to end this one: its app goes with it, at once.
  const exit = (): void => {
    supervisor.killAll();
    process.exit(0);
  };
  process.on('disconnect', exit);
  process.on('SIGTERM', exit);
}
