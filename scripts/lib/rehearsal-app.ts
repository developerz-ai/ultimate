// One app's rehearsal, in order: clone, install, the checks as it stands, the hop, the same checks
// again, and a second look at anything newly red. The order and what each outcome means live here;
// how a clone, a check or a hop is made is handed in, so the rule is testable without any of them.

import type { Finding } from './log';
import { NO_VERDICT } from './rehearsal-checks';
import type { FileChange } from './rehearsal-clone';
import type { Measured, NewRed, RouteBytes, StepVerdict } from './rehearsal-compare';
import { compareSteps, movedBytes, newLines } from './rehearsal-compare';
import type { Hop } from './rehearsal-hop';
import { ScriptError } from './script-error';

/** A clone ready to be asked: made and installed as its author committed it. */
export interface Rehearsal {
  readonly root: string;
  /** An app with a gate of its own; false for a repository that only depends on the packages. */
  readonly gated: boolean;
  check(named?: readonly string[]): Promise<readonly StepVerdict[]>;
  doctor(): Promise<readonly string[]>;
  bytes(): Promise<Measured>;
  /** Commits what the checks wrote, then hops: `x upgrade` refuses a dirty tree. */
  hop(): Promise<Hop>;
  changes(
    named: readonly string[],
  ): Promise<{ readonly files: readonly FileChange[]; readonly patch: string }>;
}

export interface AppReport {
  /** The directory `--app` named. */
  readonly app: string;
  readonly commit: string;
  /** The clone, kept under `--keep` and removed otherwise. */
  readonly root: string | null;
  /** The checks were `x verify`'s steps; false: the repository's own two scripts. */
  readonly gated: boolean;
  /** Set when nothing is known about the hop: the clone or its own install failed, and why. */
  readonly unbuilt: Finding | null;
  /** What was asked on both sides: every step not in it is a step this run says nothing about. */
  readonly checked: readonly string[];
  /** The baseline's red steps with what they said: the app's own, and never a finding. */
  readonly redBefore: readonly StepVerdict[];
  readonly hop: Hop | null;
  readonly red: readonly NewRed[];
  readonly fixed: readonly string[];
  readonly stillRed: readonly string[];
  /** Red after the hop, then green when asked again: a flake or a loaded machine, not the hop. */
  readonly unstable: readonly string[];
  readonly wrote: readonly FileChange[];
  readonly patch: string;
  readonly bytes: readonly RouteBytes[];
  readonly doctor: { readonly appeared: readonly string[]; readonly gone: readonly string[] };
  readonly ms: number;
}

/** A codemod's own files are what a reviewer reads; a patch past this is read in the kept clone. */
export const PATCH_MAX = 40_000;

const cut = (patch: string): string =>
  patch.length <= PATCH_MAX
    ? patch
    : `${patch.slice(0, PATCH_MAX)}\n… ${String(patch.length - PATCH_MAX)} more characters: --keep, then git diff --cached in the clone`;

export interface AppInput {
  readonly app: string;
  readonly commit: string;
  readonly prepare: () => Promise<Rehearsal>;
  readonly say: (stage: string) => void;
}

/** Every outcome is a report; only a failure that is not the app's or the hop's is thrown. */
export async function rehearseApp(input: AppInput): Promise<AppReport> {
  const { app, commit, say } = input;
  const started = performance.now();
  const blank: AppReport = {
    app,
    commit,
    root: null,
    gated: false,
    unbuilt: null,
    checked: [],
    redBefore: [],
    hop: null,
    red: [],
    fixed: [],
    stillRed: [],
    unstable: [],
    wrote: [],
    patch: '',
    bytes: [],
    doctor: { appeared: [], gone: [] },
    ms: 0,
  };
  const done = (found: Partial<AppReport>): AppReport => ({
    ...blank,
    ...found,
    ms: Math.round(performance.now() - started),
  });

  say('clone and install');
  let clone: Rehearsal;
  try {
    clone = await input.prepare();
  } catch (error) {
    if (!(error instanceof ScriptError)) throw error;
    return done({ unbuilt: error.toFinding() });
  }
  const { root, gated } = clone;
  say('checks before the hop');
  const before = await clone.check();
  if (before.length === 0) {
    return done({
      root,
      unbuilt: {
        code: 'X_REHEARSAL_UNBUILT',
        cause: `${app} has no app.config.ts, and its package.json has neither script to compare`,
        fix: 'bun pm pkg set scripts.typecheck="tsc --noEmit"   # in the app; commit it, then re-run',
      },
    });
  }
  const checked = before.map((step) => step.name);
  const measured = await clone.bytes();
  const warned = await clone.doctor();
  const redBefore = before.filter((step) => !step.ok);

  say('x upgrade');
  const hop = await clone.hop();
  const { files: wrote, patch } = await clone.changes(hop.codemods.flatMap((one) => one.changed));
  const hopped = { root, gated, checked, redBefore, hop, wrote, patch: cut(patch) };
  if (!hop.ok) return done(hopped);

  say('checks after the hop');
  const after = await clone.check();
  if ([before, after].every((side) => side.every((step) => step.name === NO_VERDICT))) {
    const said = after.flatMap((step) => step.lines).join(' | ');
    return done({
      ...hopped,
      unbuilt: {
        code: 'X_REHEARSAL_UNBUILT',
        cause: `${app}: its gate printed no step before the hop and none after it, so nothing was compared: ${said.slice(-600)}`,
        fix: 'x verify --json   # in the app: repair what it prints, commit it, then re-run',
      },
    });
  }
  const first = compareSteps(before, after);
  const bytes = movedBytes(measured, await clone.bytes());
  const warnedAfter = await clone.doctor();
  let { red } = first;
  let unstable: readonly string[] = [];
  if (red.length > 0) {
    say(`again: ${red.map((step) => step.name).join(', ')}`);
    const answers = await clone.check(red.map((step) => step.name));
    const again = new Set(compareSteps(before, answers).red.map((step) => step.name));
    // Only its own verdict clears a step: a gate that crashed or was killed answers for none.
    const cleared = new Set(answers.map((step) => step.name).filter((name) => !again.has(name)));
    unstable = red.filter((step) => cleared.has(step.name)).map((step) => step.name);
    red = red.filter((step) => !cleared.has(step.name));
  }
  return done({
    ...hopped,
    red,
    fixed: first.fixed,
    stillRed: first.stillRed,
    unstable,
    bytes,
    doctor: { appeared: newLines(warned, warnedAfter), gone: newLines(warnedAfter, warned) },
  });
}
