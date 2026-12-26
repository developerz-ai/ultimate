// Only the file actually named by a bare Bun invocation may fail for a missing browser driver.

// why: Bun does not expose lexical path resolution or executable basenames.
import { basename, isAbsolute, resolve } from 'node:path';
import { readCmdline } from './preload-timeout';

/** Set by the gate and `x test` when they name e2e files themselves, never by a bare `bun test`. */
export const E2E_NAMED_OPT_OUT_ENV = 'ULTIMATE_E2E_FRAMEWORK_NAMED';

/** The user-facing command for running the named file with a browser-backed e2e runner. */
export const E2E_NAMED_FILE_FIX = 'bunx x test e2e --filter <file>';

const E2E_FILE = /\.e2e\.test\.[cm]?[jt]sx?$/;
const WITH_OPERAND = new Set([
  '-c',
  '-r',
  '-t',
  '--config',
  '--coverage-dir',
  '--coverage-reporter',
  '--cwd',
  '--env-file',
  '--filter',
  '--import',
  '--max-concurrency',
  '--preload',
  '--reporter',
  '--reporter-outfile',
  '--require',
  '--rerun-each',
  '--retry',
  '--seed',
  '--shard',
  '--test-name-pattern',
  '--timeout',
  '--timings',
]);
const BOOLEAN = new Set([
  '--bail',
  '--concurrent',
  '--coverage',
  '--dots',
  '--hot',
  '--isolate',
  '--no-env-file',
  '--no-isolate',
  '--only',
  '--parallel',
  '--pass-with-no-tests',
  '--randomize',
  '--run-todo',
  '--smol',
  '--todo',
  '--update-snapshots',
  '--update-timings',
  '--watch',
  '-u',
]);

interface Selection {
  readonly worker: boolean;
  readonly selectors: readonly string[];
}

function bunSelection(cmdline: string | null): Selection | undefined {
  if (cmdline === null) return undefined;
  const [exe, subcommand, ...args] = cmdline.split('\0');
  if (exe === undefined || subcommand !== 'test') return undefined;
  if (exe !== process.execPath && !/^bun(?:\.exe)?$/.test(basename(exe))) return undefined;
  let worker = false;
  const selectors: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    if (arg === '--') {
      return { worker, selectors: [...selectors, ...args.slice(i + 1).filter(Boolean)] };
    }
    if (arg === '--test-worker') worker = true;
    else if (WITH_OPERAND.has(arg)) i++;
    else if (!arg.startsWith('-')) selectors.push(arg);
    // Unknown standalone options might consume a following token. Don't guess their arity.
    else if (!arg.includes('=') && !BOOLEAN.has(arg)) return undefined;
  }
  return { worker, selectors };
}

/** Decide at declaration time, without treating Bun's current-file argv as the original selectors. */
export function failsWithoutDriver({
  env = Bun.env,
  current = Bun.main || process.argv[1],
  read = readCmdline,
}: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly current?: string;
  readonly read?: typeof readCmdline;
} = {}): boolean {
  if (env[E2E_NAMED_OPT_OUT_ENV] === '1') return false;
  if (current === undefined || !E2E_FILE.test(current)) return false;
  const own = bunSelection(read(process.pid, true));
  if (own === undefined) return false;
  // A real parallel worker may have no selectors of its own. Only its Bun test parent has them.
  const selection =
    own.worker && own.selectors.length === 0 ? bunSelection(read(process.ppid, true)) : own;
  const file = resolve(current);
  return (
    selection !== undefined &&
    (selection === own || !selection.worker) &&
    selection.selectors.some(
      (arg) =>
        (isAbsolute(arg) || /^\.\.?[/\\]/.test(arg)) && E2E_FILE.test(arg) && resolve(arg) === file,
    )
  );
}
