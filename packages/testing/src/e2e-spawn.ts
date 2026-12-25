// The e2e app's PROCESS half: spawn it on a free port, wait for `/readyz`, restart it on the same
// port as a deploy, stop it. Split from `e2e-app.ts`, which owns the DATABASE half (the throwaway
// state directory, the reset and the seed), so this half runs against any root with an entry —
// which is what lets a unit test drive it without a Postgres.

// why: the readiness poll must not go through `globalThis.fetch` — inside `bun test` the testing
// preload SEALS it, and the app's `/readyz` would be refused as egress. `node:http` is not sealed.
import { get } from 'node:http';
// why: Bun exposes no path API — the CLI's bin is joined onto its package directory.
import { dirname, join } from 'node:path';
import { assert, DRAIN_DEADLINE_DEFAULT_MS, READINESS_GRACE_DEFAULT_MS } from '@ultimat3/core';
import type { AppProcess } from './e2e-app-process';
import { SUPERVISOR_REPLY_MS, startAppSupervisor } from './e2e-app-process';
import { E2eAppFailedError } from './e2e-errors';
import { LOOPBACK_ADDRESSES } from './free-port';
import { bindFreePorts, isPortClash } from './free-port-bind';

/** `x dev` (sync included), or the production entry `apps/web/server.ts` under `ROLE=web`. */
export type E2eAppMode = 'dev' | 'serve';

/**
 * The `x` the APP installed, read off `@ultimat3/cli`'s own `bin` entry and resolved from the app
 * root — never a global `x`, which may be a different version of the framework, and never beside
 * this module: `@ultimat3/testing` does not depend on the CLI, and the `import.meta.dir/bin.ts`
 * this was while the driver lived in cli named a file that does not exist once it moved here.
 */
export async function xBin(root: string): Promise<string> {
  let manifest: string;
  try {
    manifest = Bun.resolveSync('@ultimat3/cli/package.json', root);
  } catch {
    throw new E2eAppFailedError({
      step: 'resolve @ultimat3/cli',
      output: `@ultimat3/cli does not resolve from ${root}`,
      fix: 'bun add -d @ultimat3/cli   # in the app root: the e2e app is spawned through the CLI the app itself installed',
    });
  }
  const declared: unknown = await Bun.file(manifest).json();
  const bin =
    typeof declared === 'object' && declared !== null ? Reflect.get(declared, 'bin') : undefined;
  const x = typeof bin === 'object' && bin !== null ? Reflect.get(bin, 'x') : undefined;
  if (typeof x !== 'string') {
    throw refuse('resolve @ultimat3/cli', `${manifest} declares no "bin": { "x": … } entry`);
  }
  return join(dirname(manifest), x);
}
const POLL_MS = 250;

/**
 * How long one `/readyz` probe may hang before it counts as "not yet": an app that accepted the
 * connection mid-boot and has not answered. The readiness deadline can overshoot by one of these.
 */
export const READY_PROBE_MS = POLL_MS * 4;

/**
 * What a SIGTERM'd app is given before it is killed outright: its own designed drain at the
 * defaults — the readiness grace a deployed app holds, then `drain.deadlineMs` — because a stop
 * shorter than the drain kills an app that was doing what it was told.
 */
const TERM_GRACE_MS = READINESS_GRACE_DEFAULT_MS + DRAIN_DEADLINE_DEFAULT_MS;

/** After SIGKILL: the kernel's to deliver, bounded for a container whose init never reaps. */
const KILL_GRACE_MS = 5_000;

/**
 * The longest `stop()` is DESIGNED to take: the drain, the kill, then the supervisor's two replies
 * (the end's, and its own exit). THE deadline a hook that
 * stops an e2e app derives from — unbounded, a wedged app held the hook until Bun killed it, and
 * the browser close behind it in the same hook never ran.
 */
export const E2E_APP_STOP_MS = TERM_GRACE_MS + KILL_GRACE_MS + 2 * SUPERVISOR_REPLY_MS;

export interface SpawnedE2eApp {
  /** `http://localhost:<port>`, no trailing slash. */
  readonly base: string;
  /** The last of what the CURRENT process printed, stdout and stderr, bounded. */
  log(): string;
  /** Kill the process. Idempotent. */
  stop(): Promise<void>;
  /** Kill it and start it again on the SAME port, with `env` added — a deploy. Refused after `stop()`. */
  restart(env?: Readonly<Record<string, string>>): Promise<void>;
}

export interface SpawnE2eAppOptions {
  readonly root: string;
  readonly mode: E2eAppMode;
  /** Every spawn's environment, on top of this process's minus `NODE_ENV`. */
  readonly env: Readonly<Record<string, string>>;
  /** Already screened finite by the caller. */
  readonly readyTimeoutMs: number;
  /** `xBin(root)`, when the caller already resolved it; resolved here otherwise, in `dev` mode only. */
  readonly bin?: string | undefined;
  /** How long a SIGTERM'd app has before SIGKILL. Defaults to the app's own drain at its defaults. */
  readonly termGraceMs?: number | undefined;
}

/**
 * This process's environment minus what makes the child a TEST process. Spawned from `bun test`,
 * `NODE_ENV=test` rode along and the app resolved its environment as `test` — so a development-only
 * seam (the demo viewer an app installs instead of a sign-in route) was off and every page 401'd.
 * The app under e2e is a development app unless the caller's `env` says otherwise.
 *
 * Minus the two bindings `ULTIMATE_STATE_DIR` relocates, too — the database and the disk. The
 * harness boots on a throwaway state directory, and a developer's exported `DATABASE_URL` (their
 * integration-test Postgres) turned that into a reset of a database the run does not own: `x db
 * reset` refused it, and the e2e step went red for an environment reason (#674). A run that WANTS
 * an external one passes it in `startE2eApp({ env })`, which is spread after this.
 */
export const inherited = (): Record<string, string | undefined> => {
  const { NODE_ENV: _node, DATABASE_URL: _db, S3_ENDPOINT: _disk, ...rest } = Bun.env;
  return { ...rest, ULTIMATE_ENV: 'development' };
};

export const refuse = (step: string, output: string): E2eAppFailedError =>
  new E2eAppFailedError({ step, output });

/** Spawn the app and answer once `/readyz` does; refuses with the app's own output tail. */
export async function spawnE2eApp(options: SpawnE2eAppOptions): Promise<SpawnedE2eApp> {
  const deadline = options.readyTimeoutMs;
  const termGraceMs = options.termGraceMs ?? TERM_GRACE_MS;
  const bin = options.mode === 'serve' ? undefined : (options.bin ?? (await xBin(options.root)));
  // Whether the last refusal was the app meeting a port another process took after it was handed
  // out: read off the FULL tail, since the refusal's own cause carries a bounded copy of it.
  let clashed = false;
  // Every app process — the first, a clash's retry, each deploy's — is the supervisor's child, never
  // this process's: `bun test` kills its own children at any test's timeout, and a deploy's app
  // spawned inside a test died there, refusing every later test's request (`e2e-app-supervisor.ts`).
  // Kept bounded: an app's log is unbounded. The supervisor drains its pipes into it from the start.
  const tail = boundedTail();
  const supervisor = startAppSupervisor(tail.append);
  // A PAIR: `x dev` binds its sync node on `port + 1`, and a held neighbour exited the app at boot.
  // Its own scrape port too: every role opens one, the default is a fixed 9090, and a second app —
  // or a developer's `x dev` — already holding it is an app that dies at boot with X_PORT_IN_USE.
  // Both are bound by the app, never probed here and trusted: a port taken between the ask and
  // the bind is an app that exits at boot, and `bindFreePorts` boots it again on fresh ports.
  const booted = await bindFreePorts(
    async ([port = 0, metricsPort = 0]) => {
      tail.reset();
      clashed = false;
      const base = `http://localhost:${String(port)}`;
      const command =
        bin === undefined
          ? ['bun', 'apps/web/server.ts']
          : ['bun', bin, 'dev', '--port', String(port)];
      const spawnApp = (extra: Readonly<Record<string, string>>): AppProcess =>
        supervisor.spawn(command, options.root, {
          ...inherited(),
          ...options.env,
          METRICS_PORT: String(metricsPort),
          // The origin the app is actually reachable at. A page that renders a typed client builds
          // its absolute URLs from it, and without it `/feed` answered 500 with X_ENV_MISSING APP_URL.
          APP_URL: base,
          ...(options.mode === 'serve' ? { ROLE: 'web', PORT: String(port) } : {}),
          ...extra,
        });
      // On the monotonic clock: counted in polls, every probe an app wedged mid-boot held for its
      // whole `READY_PROBE_MS` stretched a 90 s deadline to 450 s, past any hook derived from it.
      const ready = async (child: AppProcess): Promise<void> => {
        const until = performance.now() + deadline;
        while (performance.now() < until) {
          if (child.exitCode !== null) break;
          if (await answersReady(port)) return;
          await Bun.sleep(POLL_MS);
        }
        await child.end(termGraceMs, KILL_GRACE_MS);
        // A spawn the OS refused printed nothing: its reason is the supervisor's report.
        const output = [tail.read(), child.failure()]
          .filter((part) => part !== undefined)
          .join('\n');
        clashed = isPortClash(output);
        throw refuse(`${command.join(' ')} never answered ${base}/readyz`, output);
      };
      const child = spawnApp({});
      await ready(child);
      return { base, spawnApp, ready, child };
    },
    { count: 2, pair: true, clashed: () => clashed },
  ).catch(async (error: unknown) => {
    await supervisor.close();
    throw error;
  });

  const { base, spawnApp, ready } = booted;
  let { child } = booted;
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await child.end(termGraceMs, KILL_GRACE_MS);
    await supervisor.close();
  };
  const deploy = async (next: Readonly<Record<string, string>>): Promise<void> => {
    // `stop()` is final. A child respawned here would be one no later `stop()` kills — the flag
    // already says done — and `startE2eApp` has deleted the state directory it would boot on.
    assert(
      !stopped,
      'restart() was called on an e2e app that was already stopped, so there is no app to deploy over',
      'startE2eApp({ root }) again for a fresh app — restart() is for an app that is still running',
    );
    // The same port and the same state directory — a deploy, not a second app: a tab already
    // open on `base` sees the new build on its next request, and the data it wrote is still there.
    // A deploy cannot move: the port is the one this app held a moment ago, never a fresh ask.
    await child.end(termGraceMs, KILL_GRACE_MS);
    // A `stop()` while that end ran has closed the supervisor: nothing may be spawned through it.
    assert(
      !stopped,
      'restart() was overtaken by stop(): the app was stopped while its old build was ending, so there is no app to deploy over',
      'startE2eApp({ root }) again for a fresh app — await a restart() before stop()ping its app',
    );
    tail.reset();
    child = spawnApp(next);
    await ready(child);
  };
  // One deploy at a time. Overlapping, both resumed from the one shared `end()` and both spawned on
  // the same port: one lost the bind and refused, the other's child replaced the tracked one. Each
  // waits for the one before it, whatever that one answered — a refused deploy is the caller's.
  let deploying: Promise<void> = Promise.resolve();
  return {
    base,
    log: () => tail.read(),
    stop,
    restart(next: Readonly<Record<string, string>> = {}): Promise<void> {
      const run = deploying.then(() => deploy(next));
      deploying = run.catch(() => undefined);
      return run;
    },
  };
}

const TAIL_CHARS = 16_000;

/**
 * The last `TAIL_CHARS` of what every app printed since the last `reset()` — the pipes outlive each
 * app, and `log()` is the CURRENT one's.
 */
function boundedTail(): { append(text: string): void; read(): string; reset(): void } {
  let text = '';
  return {
    append: (more) => {
      text = (text + more).slice(-TAIL_CHARS);
    },
    read: () => text,
    reset: () => {
      text = '';
    },
  };
}

/**
 * Whether the app on `port` says it is ready, on ANY address `localhost` may name. Each is dialled by
 * its number: given the name, Bun's `node:http` drops `::1` on a machine whose only IPv6 address that
 * is (every default Docker container), and `x dev`, bound to `localhost`, is on `::1` alone there. The
 * `host` header stays the name, so the app reads the request its own pages make.
 */
export async function answersReady(port: number): Promise<boolean> {
  const answers = await Promise.all(LOOPBACK_ADDRESSES.map((address) => answersOk(address, port)));
  return answers.includes(true);
}

/** One GET, answered as "2xx or not" — never a throw, and never through the sealed `fetch`. */
function answersOk(hostname: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const headers = { host: `localhost:${String(port)}` };
    const request = get({ hostname, port, path: '/readyz', headers }, (response) => {
      response.resume();
      const status = response.statusCode ?? 0;
      resolve(status >= 200 && status < 300);
    });
    request.on('error', () => resolve(false));
    request.setTimeout(READY_PROBE_MS, () => {
      request.destroy();
      resolve(false);
    });
  });
}
