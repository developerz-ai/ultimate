// `x dev` as two processes: this one supervises, a child serves — and a fresh child boots on
// the same port when a save reaches a module that defines a primitive.
//
// A save that reaches a module which DEFINES a primitive (`app-reload-graph.ts`'s pinned modules —
// a query over a slice's service, an admin page's view under `defineAdmin`) cannot be served by
// re-importing: the registries and the route table hold that module's first instance. The child
// exits `DEV_RESTART_EXIT_CODE` instead of logging "reloaded" over stale code, and this loop boots
// a fresh one on the same port. Every other save stays the in-process reload it was — a restart is
// paid only where nothing else works.

import { stringField } from '@ultimat3/core';
import type { StalePin } from './app-reload-graph';
import { devSpec } from './cmd-dev-spec';
import type { DevChildLeaving, DevDrainMessage } from './dev-child-watch';
import {
  DEV_SUPERVISOR_PID_ENV,
  devHardExitMs,
  startDevChildWatch,
  supervisorPid,
} from './dev-child-watch';
import type { AheadClaim } from './dev-lock-ahead';
import { clearLock } from './dev-lock-file';
import { strangersLoopback } from './dev-loopback';
import { devPortFor } from './dev-port';
import { DEV_PORT_TAKEN_EXIT_CODE, PORT_PICKED } from './dev-port-taken';
import { type RetiringWorker, retireThenDrain } from './dev-restart-retire';
import { PORT_RANGE } from './flag-number';
import { STOP_FAILED_EXIT_CODE } from './hold';
import { msg } from './messages';
import type { Finding } from './output';
import { parseArgs } from './parse';
import { posixRelative } from './posix-path';
import { DEV_BINDING } from './web-binding';
import { writeErrorLine } from './write-line';

/** Set on the child, `1` or `PORT_PICKED`: it serves, and a pinned save makes it exit for a restart. */
export const DEV_CHILD_ENV = 'ULTIMATE_DEV_CHILD';
/** `EX_TEMPFAIL`: "try again" — the one exit code the supervisor answers with a new child. */
export const DEV_RESTART_EXIT_CODE = 75;

/** What `dispatch` exits with for a command that threw: a boot the app's own code refused. */
const BOOT_FAILED = 1;

type Env = Readonly<Record<string, string | undefined>>;

const isDevChild = (env: Env): boolean =>
  env[DEV_CHILD_ENV] === '1' || env[DEV_CHILD_ENV] === PORT_PICKED;

/** What `superviseDev` runs: the argv as typed. */
export interface DevSupervision {
  readonly argv: readonly string[];
}

/**
 * Whether this `x …` invocation is a supervised `x dev`, and with what argv. Not for the child
 * itself, `--once` (it boots, reports and exits — nothing to restart), `--help`, or an argv the
 * parse refuses, its port included (`dispatch` reports that, in the child's place).
 */
export function devSupervision(argv: readonly string[], env: Env): DevSupervision | undefined {
  if (argv[0] !== 'dev' || isDevChild(env)) return undefined;
  try {
    const args = parseArgs(argv, [devSpec]);
    if (args.help || args.flags.get('once') === true) return undefined;
    // For its refusal alone: the parse takes `--port abc`, and this is what reads the number.
    devPortFor(args, env);
    return { argv };
  } catch {
    return undefined;
  }
}

/** A port the OS hands out for `0`, released at once — the candidate `freeDevPort` checks. */
const kernelPort = (): number => {
  const probe = Bun.serve({ hostname: DEV_BINDING.hostname, port: 0, fetch: () => new Response() });
  const port = probe.port ?? 0;
  probe.stop(true);
  return port;
};

/**
 * Whether nobody has `port` on either address of `localhost`. Asked of both, by name: a bind with no
 * hostname is IPv4 alone, and another `x dev` on `::1` was "free" to it.
 */
const portBindable = (port: number): boolean =>
  strangersLoopback(port, DEV_BINDING.hostname) === undefined;

/** Kernel candidates tried for a free PAIR before the last one is handed back unchecked. */
const PAIR_ATTEMPTS = 16;

/** Children started for one `--port 0` before the last one's refusal is the answer. */
export const PORT_TRIES = 5;

/**
 * A port whose PAIR nothing holds right now — a try for `--port 0`, never a promise: the child's
 * bind is the proof, and one that lost it is given another (`superviseDev`). `x dev` binds the web
 * role on `port` and the sync role on `port + 1` (`syncPortFor`), so a port the kernel says is
 * free proves nothing about its neighbour: asking for one alone failed the boot `X_PORT_IN_USE`
 * on a busy box whenever the neighbour was taken (`cmd-dev-orphan.live.test.ts`, 2026-10-07).
 */
export function freeDevPort(
  pick: () => number = kernelPort,
  bindable: (port: number) => boolean = portBindable,
): number {
  let port = 0;
  for (let attempt = 0; attempt < PAIR_ATTEMPTS; attempt += 1) {
    port = pick();
    if (port > 0 && port < PORT_RANGE.max && bindable(port) && bindable(port + 1)) return port;
  }
  return port;
}

/** `argv` with every `--port` removed and `--port <port>` appended. */
function withPort(argv: readonly string[], port: number): readonly string[] {
  const out: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? '';
    if (token === '--port') {
      index += 1;
      continue;
    }
    if (token.startsWith('--port=')) continue;
    out.push(token);
  }
  return [...out, '--port', String(port)];
}

/** The child as the loop sees it — `Bun.spawn`'s answer, narrowed so a test can hand one in. */
export interface DevChild {
  readonly exited: Promise<number>;
  kill(signal: 'SIGINT' | 'SIGTERM'): void;
  /** The IPC channel; absent or closed, `stopChild` falls back to the signal. */
  send?(message: DevDrainMessage): void;
  /** Whether it said it came up (`BOOTED`): one that did crashed, whatever it exits with. */
  booted?(): boolean;
  /** Whether it said it hears a `drain` message (`LISTENING`). `false` for one still loading. */
  listening?(): boolean;
  /** Where it said the dev lock is (`sayStateDir`): the supervisor may be left holding it. */
  stateDir?(): string | undefined;
}

/** What a child sends its supervisor once it listens for a `drain` message, before it opens anything. */
const LISTENING = 'x-dev-listening';
/** What it sends once it serves. */
const BOOTED = 'x-dev-booted';
/** What it sends before it claims the dev lock, with the directory that has it. */
const STATE_DIR = 'x-dev-state-dir';

/** Said by a supervised child before its claim, so it is known however that child ends. */
export function sayStateDir(env: Env, stateDir: string): void {
  if (supervisorPid(env) !== undefined) process.send?.({ type: STATE_DIR, stateDir });
}

const stateDirSaid = (message: unknown): string | undefined =>
  stringField(message, 'type') === STATE_DIR ? stringField(message, 'stateDir') : undefined;

/**
 * Asks the child to drain: a `drain` message over IPC, on every platform — on Windows
 * `kill('SIGTERM')` is TerminateProcess, which skips the drain and leaves the embedded database
 * unclean. The signal when there is no channel to ask over (it closed, or a test's child), when the
 * child does not listen yet, which has nothing open to close and dropped the message for 35 s — or
 * once `afterMs` has passed with it still running: a stop that never lands is a supervisor waiting
 * forever.
 */
export function stopChild(
  child: DevChild,
  signal: 'SIGINT' | 'SIGTERM',
  afterMs: number = devHardExitMs(),
): void {
  if (child.send !== undefined && child.listening?.() !== false) {
    try {
      child.send({ type: 'x-dev-drain', signal });
      const fallback = setTimeout(() => child.kill(signal), afterMs);
      // Never what keeps this process alive: awaiting the child's exit is.
      fallback.unref();
      void child.exited.then(() => clearTimeout(fallback));
      return;
    } catch {
      // The channel closed under us: the child is exiting or gone, and the signal is all that's left.
    }
  }
  child.kill(signal);
}

export interface SuperviseDevInput {
  readonly bin: string;
  /** As typed: `--port 0` is this loop's to pick. */
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * Resolves `true` on the next save, `false` when there is nothing left to wait for. Asked when a
   * child a SAVE asked for could not boot; absent, that child's exit code is the answer.
   */
  readonly nextSave?: (stopped: AbortSignal) => Promise<boolean>;
  /**
   * Takes the dev lock for this process before the first child is started, with that child's argv
   * (`claimAhead`): the child is a second in loading, and nothing named an `x dev` until it had.
   */
  readonly claim?: (argv: readonly string[]) => Promise<AheadClaim | undefined>;
  /** Injected by the test; `freeDevPort` in production. */
  readonly pickPort?: () => number;
  readonly spawn?: (
    command: readonly string[],
    env: Record<string, string | undefined>,
  ) => DevChild;
}

const spawnInherited = (
  command: readonly string[],
  env: Record<string, string | undefined>,
): DevChild => {
  const said = new Set<unknown>();
  let stateDir: string | undefined;
  const child = Bun.spawn([...command], {
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
    env,
    // The channel `stopChild` drains over; the child says three things back.
    ipc: (message) => {
      said.add(message);
      stateDir = stateDirSaid(message) ?? stateDir;
    },
  });
  return {
    exited: child.exited,
    kill: (signal) => child.kill(signal),
    send: (message) => child.send(message),
    booted: () => said.has(BOOTED),
    listening: () => said.has(LISTENING),
    stateDir: () => stateDir,
  };
};

/**
 * Runs children until one exits with anything but `DEV_RESTART_EXIT_CODE`, and answers that code.
 * `--port 0` is picked here and handed to the child as a number. A child that found it taken is
 * followed by one on another, until one came up: its address was printed, so every later child binds
 * that port and is refused like any typed one. So is the last of `PORT_TRIES`.
 *
 * SIGINT and SIGTERM are forwarded as a `drain` message (`stopChild`) — a terminal's Ctrl-C reaches
 * the child on its own too, and its drain is idempotent — and once one arrived no child is started
 * again: a Ctrl-C during a restart is a stop, never a respawn.
 *
 * Every other way out stops the child too: an uncaught error or a `process.exit` here reaches the
 * `exit` listener, which asks a child still running to drain. The one way no listener sees is a SIGKILL
 * of this process — the child's own watch (`dev-child-watch.ts`) answers that, from its side, off
 * the pid this loop hands it.
 */
export async function superviseDev(input: SuperviseDevInput): Promise<number> {
  const spawn = input.spawn ?? spawnInherited;
  let child: DevChild | undefined;
  let running = false;
  let restarted = false;
  let stopping = false;
  const pickPort = input.pickPort ?? freeDevPort;
  let picking = devPortFor(parseArgs(input.argv, [devSpec]), input.env) === 0;
  let argv = picking ? withPort(input.argv, pickPort()) : input.argv;
  let tries = 1;
  let stateDir: string | undefined;
  const stopped = new AbortController();
  const forward = (signal: 'SIGINT' | 'SIGTERM') => (): void => {
    stopping = true;
    stopped.abort();
    if (child !== undefined) stopChild(child, signal);
  };
  const onInt = forward('SIGINT');
  const onTerm = forward('SIGTERM');
  const onExit = (): void => {
    if (running && child !== undefined) stopChild(child, 'SIGTERM');
  };
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  process.on('exit', onExit);
  try {
    // Under the handlers: a stop that finds the lock signals this process, and is heard.
    const claimed = await input.claim?.(argv);
    stateDir = claimed?.stateDir;
    if (claimed?.clearedStale === true) writeErrorLine(msg('cli.dev.staleLock'));
    for (;;) {
      if (stopping) return 0;
      const movable = picking && tries < PORT_TRIES;
      child = spawn([process.execPath, input.bin, ...argv], {
        ...input.env,
        [DEV_CHILD_ENV]: movable ? PORT_PICKED : '1',
        [DEV_SUPERVISOR_PID_ENV]: String(process.pid),
      });
      running = true;
      const code = await child.exited;
      running = false;
      stateDir = child.stateDir?.() ?? stateDir;
      const lost = movable && code === DEV_PORT_TAKEN_EXIT_CODE;
      // A stop that met the lost port, or a child still loading (which only a signal ends, so its code
      // is 143): neither ever served, so it ended as asked.
      if (stopping) return lost || child.listening?.() === false ? 0 : code;
      if (lost) {
        tries += 1;
        argv = withPort(input.argv, pickPort());
        continue;
      }
      if (child.booted?.() === true) picking = false;
      if (code === DEV_RESTART_EXIT_CODE) {
        restarted = true;
        continue;
      }
      // The first boot's failure is the command's answer, and so is a crash of a child that came up:
      // an uncaught throw exits 1 too. A later boot's is a broken save, already reported by the
      // child that read it, and the save after it is the repair.
      const refused = code === BOOT_FAILED && child.booted?.() !== true;
      if (!restarted || !refused || input.nextSave === undefined) return code;
      writeErrorLine(msg('cli.dev.waitingForSave'));
      if (!(await input.nextSave(stopped.signal))) return code;
    }
  } finally {
    // A child hands the lock to this process for the next one, and there is no next one now. Only a
    // lock that names this pid is removed: a child, or another `x dev`, has its own.
    if (stateDir !== undefined) clearLock(stateDir);
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    process.off('exit', onExit);
  }
}

/** `apps/web/app/greet/service.ts under apps/web/app/greet/queries.ts`, one per pinned module. */
export function restartReason(root: string, pins: readonly StalePin[]): string {
  return pins
    .map(({ changed, pinned }) =>
      changed === pinned
        ? posixRelative(root, pinned)
        : `${posixRelative(root, changed)} under ${posixRelative(root, pinned)}`,
    )
    .join(', ');
}

/** `/_x`'s finding for a process nothing supervises (an embedded `startDev()` with no `onRestart`). */
export function restartFinding(root: string, pins: readonly StalePin[]): Finding {
  const first = pins[0];
  return {
    code: 'X_DEV_RESTART_REQUIRED',
    cause: `${restartReason(root, pins)} — a module that defines a primitive still holds the code before the save, and re-importing it would register a second definition`,
    fix: 'x stop --json && x dev   # restart it — a supervised `x dev` restarts itself; an embedded startDev() passes onRestart',
    at: first === undefined ? '' : posixRelative(root, first.pinned),
  };
}

/** The child's half: what `startDev` is handed, and what the hold calls once released. */
export interface ChildRestart {
  readonly options: { readonly onRestart?: (pins: readonly StalePin[], line: string) => void };
  readonly exit: (code: number) => void;
  /**
   * The worker this child booted, handed over once `startDev` returns: a restart retires it before
   * the drain, so a save never cancels a running job (`dev-restart-retire.ts`). `null` for a child
   * running no worker role. The supervisor is told the child came up.
   */
  readonly adopt: (worker: RetiringWorker | null) => void;
  /** Whether this child ends for its supervisor to start another: the lock is then handed over. */
  readonly restarting: () => boolean;
  /** Whether it was told to end for good: a signal, or its supervisor, root or database gone. */
  readonly stopped: () => boolean;
}

/**
 * Only a supervised child restarts: it says why on stderr (fd 1 may be `--json`'s one document),
 * retires its worker — every running job finishes, none is claimed — then starts core's drain (the
 * hold then releases the lock, the port and the embedded database) and exits
 * `DEV_RESTART_EXIT_CODE` once released. One restart per child however many saves land while it
 * waits. Anything else keeps the finding on `/_x`.
 *
 * A child its supervisor named (`DEV_SUPERVISOR_PID_ENV`) also watches for that supervisor's death
 * and its app root's, and stops on either — exit 1 for a root that is gone, which the supervisor,
 * if it is still there, answers by stopping rather than respawning into nothing.
 */
export function childRestart(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
  watch: typeof startDevChildWatch = startDevChildWatch,
  retire: (worker: RetiringWorker | null) => Promise<void> = retireThenDrain,
): ChildRestart {
  if (!isDevChild(env)) {
    return {
      options: {},
      exit: () => undefined,
      adopt: () => undefined,
      restarting: () => false,
      stopped: () => false,
    };
  }
  let leaving: 'restart' | DevChildLeaving | undefined;
  let worker: RetiringWorker | null = null;
  let restarting = false;
  let adopted = false;
  const watched =
    supervisorPid(env) === undefined
      ? undefined
      : watch(root, env, (why) => {
          // A stop ends a restart under way too: asked to end, it must not be started again.
          if (leaving === undefined || leaving === 'restart') leaving = why;
        });
  if (watched !== undefined) process.send?.(LISTENING);
  return {
    options: {
      // `line` is the rebuild's, rendered for the restart's own cause (`dev-rebuild.ts`): a pinned
      // module, a changed route table or a load finding that appeared or cleared.
      onRestart: (_pins, line) => {
        // Already stopping for a signal (`x stop`, Ctrl-C) or a gone supervisor or root: a save
        // landing during that drain must not respawn a child its operator asked to end.
        if (leaving !== undefined && leaving !== 'restart') return;
        writeErrorLine(line);
        leaving ??= 'restart';
        watched?.stopping(DEV_RESTART_EXIT_CODE);
        if (restarting) return;
        restarting = true;
        // Never rejects: a failed retire is logged and the drain still runs (`retireThenDrain`).
        void retire(worker);
      },
    },
    adopt: (booted) => {
      worker = booted;
      adopted = true;
      if (watched !== undefined) process.send?.(BOOTED);
    },
    restarting: () => leaving === 'restart',
    stopped: () => leaving !== undefined && leaving !== 'restart',
    exit: (code) => {
      // A stop that failed: the hold rethrows it, and the command prints it and exits.
      if (code === STOP_FAILED_EXIT_CODE) return;
      if (leaving === 'restart') process.exit(DEV_RESTART_EXIT_CODE);
      else if (leaving === 'root' || leaving === 'database') process.exit(1);
      // Told to stop while it booted: a clean end, never the boot error the drain caused.
      else if (!adopted) process.exit(code);
    },
  };
}
