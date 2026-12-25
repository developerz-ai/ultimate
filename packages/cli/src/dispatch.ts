// The one place the CLI does I/O: parse, run, render, exit. Commands return data; this decides
// whether it is printed as text or JSON and what the process exits with. Errors take the same
// path as results, so a failure is machine-readable exactly like a success.

// why: a synchronous bin probe at the one place a result is rendered; Bun has no path helpers.
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { currentLogStream, installFixSpelling, setLogStream } from '@ultimat3/core';
import { requireAppRoot, requireBunVersion } from './app-root';
import { createHelpCommand } from './cmd-help';
import type { CommandContext } from './command';
import { UnknownCommandError } from './errors';
import type { Runner } from './exec';
import { exec } from './exec';
import type { CommandResult } from './output';
import { exitCodeFor, findingFrom, render } from './output';
import type { ReaderOptions } from './output-findings';
import { runnableFix } from './output-findings';
import type { ParsedArgs } from './parse';
import { parseArgs, wantsJson } from './parse';
import { commandFor, SPECS } from './registry';
import { applyRootEnv, rootEnvChanges } from './root-env';

export interface DispatchOptions {
  readonly argv: readonly string[];
  /**
   * The directory the PROCESS started in (`bin.ts` passes `process.cwd()`): `--cwd` resolves
   * against it, and it is the only directory whose `.env*` Bun loaded on its own.
   */
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly bunVersion: string;
  readonly runner?: Runner;
  readonly write: (line: string) => void;
  /**
   * Where a result declaring `stream: 'stderr'` goes. Optional, and it falls back to `write`: an
   * embedding caller that supplies one sink must still SEE the line, and `create-ultimate`'s entry
   * point — which can only ever reach `x new` — would otherwise have to declare a sink for a case
   * it cannot produce. `bin.ts` passes the real fd 2.
   */
  readonly writeError?: (line: string) => void;
  /**
   * How the caller invoked this process, up to and including the subcommand — passed straight to
   * `CommandContext.invocation` and read by the `fix:` lines that quote a whole command back.
   * `create-ultimate` is the one caller that supplies it, because it is the one entry point whose
   * name is not `x`.
   */
  readonly invocation?: string;
}

/**
 * Which sink a result is written to. One function because `dispatch` writes in five places — the
 * version refusal, the parse failure, the unknown command, the result and the catch — and a rule
 * about fd 1 that four of them apply is not a rule.
 */
export const sinkFor = (
  result: CommandResult,
  options: Pick<DispatchOptions, 'write' | 'writeError'>,
): ((line: string) => void) =>
  result.stream === 'stderr' ? (options.writeError ?? options.write) : options.write;

/** `x` where Bun links it: on POSIX, and the shim it writes on Windows. */
const LOCAL_BINS = ['x', 'x.exe'];

const resolveCwd = (cwd: string, flag: string | undefined): string => {
  if (flag === undefined) return cwd;
  return isAbsolute(flag) ? flag : resolve(cwd, flag);
};

/**
 * Whether this reader's fixes should name `bunx x`. Only where it resolves to the app's own CLI: with
 * no local bin, `bunx x` fetches whatever npm calls `x`, and a global `x` is what ran anyway. An
 * entry point with its own name (`invocation`, `create-ultimate`) already names its runner.
 */
const readerFor = (cwd: string, invocation: string | undefined): ReaderOptions => {
  if (invocation !== undefined) return {};
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (LOCAL_BINS.some((bin) => existsSync(join(dir, 'node_modules', '.bin', bin)))) {
      return { bunxRunner: true };
    }
    if (dirname(dir) === dir) return {};
  }
};

const errorResult = (command: string, error: unknown): CommandResult => ({
  ok: false,
  command,
  summary: 'command failed',
  findings: [findingFrom(error)],
  exitCode: 1,
});

/**
 * Returns the exit code instead of calling process.exit, so a test can drive the whole CLI end to
 * end without terminating the test runner.
 */
/**
 * `argv` as a refusal's fix pastes it back: every word typed, less `--cwd` (the fix names the
 * directory itself) and the JSON switch (it ends with one). Rebuilt from the command's name alone,
 * `x db migrate` came back as `x db`, a second refusal. Cut at a bare `--`: the fix appends its
 * `--json` last, and behind a passthrough tail that switch would be the other tool's.
 */
export function typedWords(argv: readonly string[]): readonly string[] {
  const words: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index] as string;
    if (word === '--') break;
    if (word === '--cwd') index += 1;
    else if (word !== '--json' && word !== '-j' && !word.startsWith('--cwd=')) words.push(word);
  }
  return words;
}

export async function dispatch(options: DispatchOptions): Promise<number> {
  const earlyReader = readerFor(options.cwd, options.invocation);
  // Its own branch, ahead of the parse: an unsupported Bun is a fact about the environment and
  // outranks anything argv says.
  try {
    requireBunVersion(options.bunVersion);
  } catch (error) {
    const failure = errorResult('x', error);
    sinkFor(failure, options)(render(failure, wantsJson(options.argv), false, earlyReader));
    return 1;
  }

  let args: ParsedArgs;
  try {
    args = parseArgs(options.argv, SPECS);
  } catch (error) {
    // `wantsJson`, not `includes('--json')`: a typo'd flag or a typo'd command is exactly the case
    // an agent hits while always passing `-j`, and the short form rendered prose it then parsed.
    const result = errorResult('x', error);
    sinkFor(result, options)(render(result, wantsJson(options.argv), false, earlyReader));
    return 1;
  }

  const command = commandFor(args.command);
  if (command === undefined) {
    const result = errorResult(
      args.command,
      new UnknownCommandError({
        path: args.command,
        known: SPECS.map((spec) => spec.name),
      }),
    );
    sinkFor(result, options)(render(result, args.json, false, earlyReader));
    return 1;
  }

  // `--help` on any command is answered by help itself, never by the command's own branch.
  const target = args.help ? createHelpCommand(() => SPECS) : command;
  const helpArgs: ParsedArgs = args.help
    ? { ...args, command: 'help', positionals: [args.command] }
    : args;

  const cwd = resolveCwd(
    options.cwd,
    typeof args.flags.get('cwd') === 'string' ? String(args.flags.get('cwd')) : undefined,
  );
  // The ROOT's `.env*`, not the cwd's: Bun loaded the PROCESS cwd's at startup (`options.cwd`,
  // before `--cwd` moved it), and a command run from `apps/web` finds its root by walking up.
  // Applied to the process env too when that IS the env passed in (`applyRootEnv`), so a package
  // reading `Bun.env` directly sees what the command sees — another app's keys removed included.
  const env = applyRootEnv(
    options.env,
    await rootEnvChanges({ cwd, processCwd: options.cwd, env: options.env }),
  );
  const reader = readerFor(cwd, options.invocation);
  const ctx: CommandContext = {
    args: helpArgs,
    cwd,
    runner: options.runner ?? exec,
    env,
    bunVersion: options.bunVersion,
    ...(options.invocation === undefined ? {} : { invocation: options.invocation }),
    reader,
  };

  // Put back in the `finally`: the stream is process-wide, so a dispatch that left `stderr` behind
  // moved every later line of an embedding process — the next test file's, on a shared worker.
  const callerStream = currentLogStream();
  // What this process renders outside `render`: an HTTP body, the overlay, an MCP answer, a log
  // line. `x dev` and `x mcp serve` go on rendering until their `hold` ends, below.
  const unspell = reader.bunxRunner === true ? installFixSpelling(runnableFix) : undefined;
  try {
    // `--json` means fd 1 carries ONE document, and every command that boots an app logs through
    // core's module-scope `logger`, whose default writer is stdout: `x db migrate --json` printed
    // `ultimate migrate applied` and then the command's own object, so `json.load` on the output
    // of a command whose whole contract is `--json` raised on the second. Decided HERE, once, for
    // all thirty commands — a rule each booting command had to remember is a rule the next one
    // forgets. A server's stdout stays its log stream; this is about the CLI process only.
    // Set on EVERY dispatch, both ways: the stream is process-wide state, so `if (args.json)`
    // alone left a JSON run's `stderr` in place for the next non-JSON one — one `x` process
    // dispatching twice (the MCP host, a test, an embedding caller) lost its boot logs off stdout.
    setLogStream(args.json ? 'stderr' : 'stdout');
    // The reader `CommandSpec.requiresApp` never had. Its doc said "the dispatcher enforces it" and
    // `dispatch` did not read the field at all: the guarantee held only because all 17 declaring
    // commands happen to call `requireAppRoot` themselves, so a new command that declares it and
    // forgets the call ran outside an app with no refusal. Each of those 17 calls stays — they are
    // what hands a command the root it works in, and several name a subcommand this cannot see
    // (`env init`, `secrets set`) — but the DECLARATION is now what decides, ahead of any check a
    // command makes about its own arguments. `--help` is exempt because `target` is then the help
    // command, which declares nothing: usage for a command must be readable from anywhere.
    if (target.spec.requiresApp === true) {
      requireAppRoot(target.spec.name, ctx.cwd, typedWords(options.argv));
    }
    const result = await target.run(ctx);
    sinkFor(result, options)(render(result, args.json, args.flags.get('verbose') === true, reader));
    // `x dev` and `x mcp serve --transport http` are still listening here: report first, so the
    // url is on stdout the moment it is reachable, then stay in the process until the drain that
    // stops them. Without this the exit code below is what takes the server down.
    await result.hold?.();
    return exitCodeFor(result);
  } catch (error) {
    const result = errorResult(args.command, error);
    sinkFor(result, options)(render(result, args.json, false, reader));
    return 1;
  } finally {
    setLogStream(callerStream);
    unspell?.();
  }
}
