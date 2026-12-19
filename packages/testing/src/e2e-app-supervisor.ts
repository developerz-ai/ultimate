// Single responsibility: the process that OWNS the e2e app, run as `bun e2e-app-supervisor.ts`.
// `bun test` kills every process spawned after its preloads when ANY test times out, so an app a
// deploy respawned inside a test died at the next timeout. Spawned once from the e2e preload, this
// process is not on that list, and neither are the apps it spawns.
//
// Over IPC (`e2e-app-process.ts` is the other side):
//   in   { op: 'spawn', id, command, cwd, env }   ·   { op: 'end', id, termGraceMs, killGraceMs }
//   out  { op: 'exited', id, code }               ·   { op: 'ended', id }
// The app's output is this process's own stdout and stderr, inherited. When the test process goes
// away (the IPC channel closes), the app is killed with it: nothing outlives the run.

interface Running {
  readonly app: Bun.Subprocess;
  readonly abort: AbortController;
}

const apps = new Map<number, Running>();

const field = (message: unknown, key: string): unknown =>
  typeof message === 'object' && message !== null ? Reflect.get(message, key) : undefined;

const strings = (value: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (typeof value !== 'object' || value === null) return out;
  for (const [key, entry] of Object.entries(value)) if (typeof entry === 'string') out[key] = entry;
  return out;
};

const send = (message: Record<string, unknown>): void => {
  process.send?.(message);
};

const within = (ms: number, work: Promise<unknown>): Promise<boolean> =>
  Promise.race([work.then(() => true), Bun.sleep(ms).then(() => false)]);

function spawn(message: unknown): void {
  const id = Number(field(message, 'id'));
  const command = field(message, 'command');
  if (!Array.isArray(command) || !command.every((part) => typeof part === 'string')) return;
  const abort = new AbortController();
  // A server runs until it is told to end: its deadline is that abort, never a fixed timeout.
  const app = Bun.spawn(command, {
    cwd: String(field(message, 'cwd')),
    env: strings(field(message, 'env')),
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
    signal: abort.signal,
  });
  apps.set(id, { app, abort });
  void app.exited.then((code) => send({ op: 'exited', id, code }));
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

const killAll = (): void => {
  for (const { app, abort } of apps.values()) {
    app.kill('SIGKILL');
    abort.abort();
  }
};

process.on('message', (message: unknown) => {
  const op = field(message, 'op');
  if (op === 'spawn') spawn(message);
  else if (op === 'end') void end(message);
});
// The test process is gone, or was told to end this one: its app goes with it, at once.
process.on('disconnect', () => {
  killAll();
  process.exit(0);
});
process.on('SIGTERM', () => {
  killAll();
  process.exit(0);
});
