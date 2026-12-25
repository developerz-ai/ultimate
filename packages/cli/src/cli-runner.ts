// How this process's reader runs the CLI that is talking to them. One answer for every printed line:
// `bunx x` is ours only where an install links it, and anywhere else npm answers it with somebody
// else's package of that name.

// why: synchronous probes at the one place a line is rendered; Bun has no path helpers.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { singleLine } from '@ultimat3/core';
import { LINKED_RUNNER, runnableFix } from './output-findings';
import { quoteArg } from './shell-quote';

/** A wrapper's own spelling of `x`, printed as it is given: `bun run x --`, `./tools/x`. */
export const CLI_COMMAND_ENV = 'ULTIMATE_CLI_COMMAND';

/** `x` where Bun links it: on POSIX, and the shim it writes on Windows. */
const LOCAL_BINS = ['x', 'x.exe'];

const BIN = join(import.meta.dir, 'bin.ts');

/**
 * Whether `bunx x`, typed in `from`, is this framework's CLI. `bunx` takes the nearest linked `x`, so
 * the nearest decides: one that lies beside no `@ultimat3/cli` is another package's.
 */
function linksOurs(from: string): boolean {
  for (let dir = from; ; dir = dirname(dir)) {
    const modules = join(dir, 'node_modules');
    if (LOCAL_BINS.some((bin) => existsSync(join(modules, '.bin', bin)))) {
      return existsSync(join(modules, '@ultimat3', 'cli'));
    }
    if (dirname(dir) === dir) return false;
  }
}

/** This process by its full path, right in every directory. A compiled `x` has no source on disk. */
const byPath = (): string =>
  existsSync(BIN) ? `bun ${quoteArg(BIN)}` : quoteArg(process.execPath);

/** The words that run this CLI from `from`, where the reader's shell stands. */
export function cliRunner(from: string, env: Readonly<Record<string, string | undefined>>): string {
  const named = env[CLI_COMMAND_ENV]?.trim();
  if (named !== undefined && named !== '') return singleLine(named);
  return linksOurs(from) ? LINKED_RUNNER : byPath();
}

/** A line that cites `x …`, for one printed outside `render`, and by a script outside `dispatch`. */
export const runnableHere = (line: string): string =>
  runnableFix(line, cliRunner(process.cwd(), Bun.env));
