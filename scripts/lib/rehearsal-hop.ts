// The hop itself: this tree's `x upgrade`, the command an app author runs — pins, Bun floor, install,
// codemods, agent kit, guards — with the stages that would run the app answered without running.
// The rehearsal's own checks judge the tree it leaves, against the same checks taken before it.

import { dispatch } from '../../packages/cli/src/dispatch';
import type { ExecResult, Runner } from '../../packages/cli/src/exec';
import { exec } from '../../packages/cli/src/exec';
import { KEEP_GLOBAL_CLI_ENV, LOCAL_CLI_BIN } from '../../packages/cli/src/local-cli';
import { isJsonObject } from '../../packages/core/src/json-object';
import type { CodemodOutcome, HandStep } from '../upgrade-fixtures-verdict';
import { commandDocument, readHop } from '../upgrade-fixtures-verdict';
import { errorLines } from './rehearsal-checks';
import type { Env } from './rehearsal-clone';
import { asOverlay } from './stranger-env';

/**
 * A command of the hop's this rehearsal does not run: `x exercise` calls every handler of the app,
 * `x verify` past `boundaries` (which decides the missing guards) is judged by our own checks, and
 * a repository with no app has its two scripts run by them too.
 */
export function leftToChecks(command: readonly string[]): boolean {
  const [, first = '', ...rest] = command;
  if (first === 'run') return rest[0] === 'typecheck' || rest[0] === 'test';
  if (!first.replaceAll('\\', '/').endsWith(LOCAL_CLI_BIN.replaceAll('\\', '/'))) return false;
  if (rest[0] === 'exercise') return true;
  if (rest[0] !== 'verify' || rest[1] === 'plan') return false;
  return rest[1] !== '--only' || rest[2] !== 'boundaries';
}

const answered = (command: readonly string[]): ExecResult => ({
  command,
  code: 0,
  ok: true,
  stdout: JSON.stringify({ ok: true, command: 'verify', summary: 'left to the rehearsal checks' }),
  stderr: '',
  durationMs: 0,
});

/** The hop's runner: every child in `env` and nothing else, the stages above answered in place. */
export const hopRunner =
  (env: Env, spawn: Runner = exec): Runner =>
  async (command, options) => {
    if (leftToChecks(command)) return answered(command);
    const only = Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    return spawn(command, {
      ...options,
      env: { ...asOverlay(Bun.env, only), ...options.env },
    });
  };

export interface Hop {
  readonly ok: boolean;
  readonly from: string | null;
  readonly to: string | null;
  /** Why it did not land: the refusal's code, cause and fix, or its last words. */
  readonly why: readonly string[];
  readonly codemods: readonly CodemodOutcome[];
  /** What the release leaves to the author's hand: skipped codemods, guards, Bun pins. */
  readonly owed: readonly HandStep[];
}

/** A codemods run that died is a field of the report, beside pins that did land. */
const codemodFailure = (document: unknown): readonly string[] => {
  const data = isJsonObject(document) ? document['data'] : undefined;
  const codemods = isJsonObject(data) ? data['codemods'] : undefined;
  const failure = isJsonObject(codemods) ? codemods['failure'] : undefined;
  return isJsonObject(failure) ? [`${String(failure['code'])}: ${String(failure['cause'])}`] : [];
};

/** The hop's report as this rehearsal reads it; the doctor's half is compared apart, not here. */
export function readUpgrade(output: string): Hop {
  const document = commandDocument(output, 'upgrade') ?? commandDocument(output, 'x');
  const reading = readHop(document);
  if (document === undefined || reading === undefined) {
    return { ok: false, from: null, to: null, why: errorLines(output), codemods: [], owed: [] };
  }
  const { from, to, refusals, codemods, handSteps } = reading;
  const why = [...refusals.map((one) => `${one.code}: ${one.cause}`), ...codemodFailure(document)];
  // The stages left to our checks answered green, so a red document is the hop's own failure.
  const ok = document['ok'] === true;
  return {
    ok,
    from,
    to,
    why: ok ? [] : why.length > 0 ? why : [reading.summary],
    codemods: codemods ?? [],
    owed: handSteps.filter((step) => !step.required && step.source !== 'doctor'),
  };
}

/** `x upgrade --to <target>` over the clone at `root`, in this process and in `env`'s children. */
export async function hopTo(root: string, target: string, env: Env): Promise<Hop> {
  const printed: string[] = [];
  await dispatch({
    argv: ['upgrade', '--to', target, '--json'],
    cwd: root,
    env: { ...env, [KEEP_GLOBAL_CLI_ENV]: '1' },
    bunVersion: Bun.version,
    runner: hopRunner(env),
    write: (line) => printed.push(line),
  });
  return readUpgrade(printed.join('\n'));
}
