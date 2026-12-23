// The conflicts of a `main` -> `next` merge that need no person: a package.json whose version stamps
// moved on both sides, and bun.lock. Stamps take main's (only main releases), then git merges what is
// left of the file; the lock is main's, regenerated from the merged manifests and read back.

// why: Bun ships no path joiner.
import { join } from 'node:path';
import { EXACT_PIN, repinFrameworkDeps, setOwnVersion } from './lib/release-text';
import type { RunResult } from './lib/run';

export type Command = (command: readonly string[]) => Promise<RunResult>;

export const LOCKFILE = 'bun.lock';
export const isManifest = (path: string): boolean => /(?:^|\/)package\.json$/.test(path);

/** main's lock is the start: from scratch, `bun install` would also move every external range. */
export const LOCK_COMMANDS: readonly (readonly string[])[] = [
  ['git', 'checkout', '--theirs', '--', LOCKFILE],
  ['bun', 'install', '--lockfile-only'],
  // Bun leaves a workspace's recorded `@ultimat3/*` ranges stale; this is the one that moves them.
  ['bun', 'run', 'scripts/lockfile-pins.ts', '--write'],
  ['bun', 'install', '--lockfile-only', '--frozen-lockfile'],
  ['git', 'add', '--', LOCKFILE],
];

const OWN_VERSION = /"version":\s*"([^"]+)"/;
const FRAMEWORK_DEP = /"@ultimat3\/[a-z0-9-]+":\s*"([^"]+)"/g;

/** `text` with every version stamp `main` carries: its own version and the lockstep pins. */
export function restamped(text: string, main: string): string {
  const own = OWN_VERSION.exec(main)?.[1];
  const pin = [...main.matchAll(FRAMEWORK_DEP)]
    .map((match) => match[1] ?? '')
    .find((range) => EXACT_PIN.test(range));
  const versioned = own === undefined ? text : setOwnVersion(text, own);
  return pin === undefined ? versioned : repinFrameworkDeps(versioned, pin);
}

const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/**
 * Merges one conflicted manifest again over restamped sides. False, and the file untouched, when a
 * difference that is no stamp conflicts, or one side added or deleted the file.
 */
async function mergeManifest(root: string, path: string, run: Command): Promise<boolean> {
  const staged = await run(['git', 'checkout-index', '--stage=all', '--temp', '--', path]);
  // `<base> <next> <main>\t<path>`, a `.` for a stage the file is absent from.
  const temps = (staged.output.split('\t')[0] ?? '').split(' ').filter((name) => name !== '.');
  try {
    const [base, next, main] = temps;
    if (!staged.ok || base === undefined || next === undefined || main === undefined) return false;
    const stamps = await Bun.file(join(root, main)).text();
    for (const side of [base, next]) {
      const file = Bun.file(join(root, side));
      await Bun.write(file, restamped(await file.text(), stamps));
    }
    const merged = await run(['git', 'merge-file', '--quiet', next, base, main]);
    const text = await Bun.file(join(root, next)).text();
    if (!merged.ok || !isJson(text)) return false;
    await Bun.write(join(root, path), text);
    return (await run(['git', 'add', '--', path])).ok;
  } finally {
    for (const temp of temps) {
      const file = Bun.file(join(root, temp));
      if (temp !== '' && (await file.exists())) await file.delete();
    }
  }
}

export interface Resolution {
  readonly resolved: readonly string[];
  /** What a person decides: every other file, and the lock while a manifest is among them. */
  readonly left: readonly string[];
  /** The step that could not run, with its output: no verdict, so nothing may be committed. */
  readonly failed?: RunResult;
}

export async function resolveMechanical(
  root: string,
  files: readonly string[],
  run: Command,
): Promise<Resolution> {
  const resolved: string[] = [];
  const left = files.filter((path) => !isManifest(path) && path !== LOCKFILE);
  for (const path of files.filter(isManifest)) {
    ((await mergeManifest(root, path, run)) ? resolved : left).push(path);
  }
  if (!files.includes(LOCKFILE)) return { resolved, left };
  if (left.some(isManifest)) return { resolved, left: [...left, LOCKFILE] };
  for (const command of LOCK_COMMANDS) {
    const done = await run(command);
    if (!done.ok) return { resolved, left: [...left, LOCKFILE], failed: done };
  }
  return { resolved: [...resolved, LOCKFILE], left };
}
