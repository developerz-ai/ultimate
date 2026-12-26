// The per-test default deadline, per FILE: 20 s for a file that reaches a database or boots the app,
// Bun's own 5 s for a pure unit. Seeded tests (a hashed password, a job through the queue) take
// 1–3 s alone and 5+ s on a loaded runner, and failed one adopter's gate at random (PRs #41–#63).
//
// Per file because Bun's default is: a `setDefaultTimeout` made in a preload reaches the FIRST file
// only, and every later file starts back at `--timeout` (Bun 1.4.5, measured in
// `preload-timeout.test.ts`) — so the adopter's preload-level `setDefaultTimeout(20_000)` covered
// one file per worker. Applied as each file loads (`onFileBoundary`, which runs inside the load,
// before the file registers a test), so the file's own `setDefaultTimeout` still wins.

import { setDefaultTimeout } from 'bun:test';
// why: the boundary hook is synchronous and Bun ships no synchronous file read.
import { readFileSync } from 'node:fs';
import { paced } from '@ultimat3/core/test-pace';
import { onFileBoundary } from './file-boundary';

/** A database or app file's default deadline, before this machine's pace stretches it. */
export const DB_TEST_TIMEOUT_MS = 20_000;

/**
 * What marks a file as one that reaches a database or boots the app. Erring wide is cheap — a real
 * hang in a misread unit reports at 20 s instead of 5 — and erring narrow is the flake this exists
 * to end, so any one signal is enough:
 *
 * - an import whose specifier has a `db` segment: `@ultimat3/db`, the app's `@<app>/db/testing`,
 *   `../db/client` — the one name every app gives its database package;
 * - a framework entry point that boots a database or the app: `testApp`, `describeApp`,
 *   `startE2eApp`, `e2eTest`, `liveTest`, `jobTest`, the seed and database helpers;
 * - a fixture-bag test that destructures the app's `seed` fixture.
 */
const SIGNALS: readonly RegExp[] = [
  /\bfrom\s+['"](?:[^'"]*\/)?db(?:\/[^'"]*)?['"]/,
  /\bimport\(\s*['"](?:[^'"]*\/)?db(?:\/[^'"]*)?['"]\s*\)/,
  /\b(?:testApp|describeApp|startE2eApp|e2eTest|liveTest|jobTest|seedFixture|seedGraph|insertSeedGraph|reusableDatabase|acquireWorkerDatabase|setDbClient)\b/,
  /\(\s*\{[^}]*\bseed\b[^}]*\}\s*\)\s*=>/,
];

/** Whether a test file's source reaches a database or boots the app. */
export const touchesDatabase = (source: string): boolean =>
  SIGNALS.some((signal) => signal.test(source));

/**
 * `bun test --timeout=<ms>` as this process was started — a preload sees no flags in
 * `process.argv` — read off `/proc` (Linux) or `ps` (macOS, the BSDs). `undefined` when the command
 * line names none; `null` when it cannot be read at all (Windows), which is not the same answer: a
 * deadline the run may have been given is unknown, so `fileDefaultTimeout` leaves Bun's alone.
 */
export function cliTimeoutMs(read: () => string | null = readCmdline): number | undefined | null {
  let text: string | null;
  try {
    text = read();
  } catch {
    return null;
  }
  if (text === null) return null;
  const args = text.split('\0');
  for (const [index, arg] of args.entries()) {
    const value = arg.startsWith('--timeout=') ? arg.slice('--timeout='.length) : undefined;
    const raw = value ?? (arg === '--timeout' ? args[index + 1] : undefined);
    const ms = Number(raw);
    if (raw !== undefined && Number.isFinite(ms) && ms > 0) return ms;
  }
  return undefined;
}

/** A preload runs before every file: a `ps` that hangs must not hold the suite. */
const PS_DEADLINE_MS = 2_000;

/** What `psCmdline` needs of a `ps` run: whether it exited 0, and what it printed. */
export type PsProbe = (argv: readonly string[]) => {
  readonly success: boolean;
  readonly stdout: string;
};

const runPs: PsProbe = (argv) => {
  const run = Bun.spawnSync([...argv], { stderr: 'ignore', timeout: PS_DEADLINE_MS });
  return { success: run.success, stdout: run.stdout.toString() };
};

/**
 * This process's arguments from `ps`, NUL-joined as `/proc/self/cmdline` spells them, or `null`
 * when `ps` is missing (spawning it throws), slow or answers nothing. Split on whitespace: an
 * argument holding a space splits too, which no `--timeout` value does.
 */
export function psCmdline(pid: number = process.pid, probe: PsProbe = runPs): string | null {
  let ran: ReturnType<PsProbe>;
  try {
    ran = probe(['ps', '-o', 'args=', '-p', String(pid)]);
  } catch {
    return null;
  }
  const text = ran.success ? ran.stdout.trim() : '';
  return text === '' ? null : text.split(/\s+/).join('\0');
}

/** Read one PID. Callers that need exact argument boundaries must not use flattened `ps` output. */
export const readCmdline = (pid = process.pid, exact = false): string | null => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const text = readFileSync(`/proc/${pid === process.pid ? 'self' : pid}/cmdline`, 'utf8');
    return text === '' ? null : text;
  } catch {
    return exact ? null : psCmdline(pid);
  }
};

export interface FileTimeoutSource {
  readonly read?: (path: string) => string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** `cliTimeoutMs()`'s answer: `null` is a command line that could not be read. */
  readonly cliTimeout?: number | undefined | null;
}

/**
 * The default this test file should run under, or undefined to leave Bun's (`--timeout`, else
 * 5 s). Never LOWERS a `--timeout` the run was given: it is the larger of the two — and where the
 * command line cannot be read, the run's own deadline is unknown, so Bun's is left in place.
 */
export function fileDefaultTimeout(
  path: string,
  source: FileTimeoutSource = {},
): number | undefined {
  if (!/\.test\.[cm]?[jt]sx?$/.test(path)) return undefined;
  let text: string;
  try {
    text = (source.read ?? ((file: string) => readFileSync(file, 'utf8')))(path);
  } catch {
    return undefined;
  }
  if (!touchesDatabase(text)) return undefined;
  const given = 'cliTimeout' in source ? source.cliTimeout : cliTimeoutMs();
  if (given === null) return undefined;
  const ms = paced(DB_TEST_TIMEOUT_MS, source.env);
  return given === undefined ? ms : Math.max(ms, given);
}

/** Set the default for the file loading now, and for each file after it. Called by the preload. */
export function installFileTimeouts(): void {
  const cliTimeout = cliTimeoutMs();
  const apply = (): void => {
    const ms = fileDefaultTimeout(Bun.main, { cliTimeout });
    if (ms !== undefined) setDefaultTimeout(ms);
  };
  // `Bun.main` is the test file being loaded: at preload time the first, at each boundary the next.
  apply();
  onFileBoundary(apply);
}
