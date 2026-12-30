// The rounds of the hunts GitHub still holds, read back out of their artifacts: what says how many
// orders of a suite have run since a test last failed. Only hunts of `main` that ended, and only what
// a round wrote: a run whose documents expired says nothing. One that could not be read, or that lacks
// a round, is kept as that, for the round nobody has may be the one that failed.

import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp, and no rm of a directory.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { Glob } from 'bun';
import { titlesOf } from './flake-hunt-file';
import type { HuntSuite, RoundDoc } from './flake-hunt-round';
import { HUNT_ROUNDS, HUNT_SUITES, roundFrom } from './flake-hunt-round';
import { jsonDocument } from './lib/health-narrow';
import type { Gh, Ledger } from './lib/issue-ledger';
import { refusedCall } from './lib/issue-ledger';
import type { Finding } from './lib/log';

/** One hunt, read once and asked of every issue. */
export interface Hunt {
  /** When it started. */
  readonly at: string;
  /** Not every round of it could be read: it proves nothing, and may hide a failure. */
  readonly unread: boolean;
  /** Each title a round of it failed under, and the suites that did. */
  readonly failed: ReadonlyMap<string, ReadonlySet<HuntSuite>>;
  /** The seeds of the rounds that ran to their end. A seed replayed by hand is one order. */
  readonly orders: Readonly<Record<HuntSuite, readonly number[]>>;
}

/** Every round `flake-hunt.yml` runs is among `rounds`: an upload that failed leaves the others. */
const isWhole = (rounds: readonly RoundDoc[]): boolean =>
  HUNT_SUITES.every((suite) =>
    HUNT_ROUNDS.every((n) => rounds.some((one) => one.suite === suite && one.round === n)),
  );

export function huntOf(at: string, rounds: readonly RoundDoc[]): Hunt {
  const failed = new Map<string, Set<HuntSuite>>();
  for (const round of rounds) {
    for (const title of titlesOf(round))
      failed.set(title, (failed.get(title) ?? new Set()).add(round.suite));
  }
  const [unit, live] = HUNT_SUITES.map((suite) =>
    rounds.filter((round) => round.suite === suite && round.complete).map((round) => round.seed),
  );
  return { at, unread: !isWhole(rounds), failed, orders: { unit: unit ?? [], live: live ?? [] } };
}

export const unreadHunt = (at: string): Hunt => huntOf(at, []);

export interface History {
  readonly hunts: readonly Hunt[];
  readonly findings: readonly Finding[];
}

/** `retention-days` of `flake-hunt.yml`'s round documents: an older run has none left to ask for. */
export const KEPT_DAYS = 90;
/** Weekly, and by hand now and then: far more hunts than `KEPT_DAYS` has held. */
const RUN_LIMIT = 100;
const PREFIX = 'flake-hunt-';

const RUNS = [
  ...['run', 'list', '--workflow', 'flake-hunt.yml', '--branch', 'main', '--status', 'completed'],
  ...['--limit', String(RUN_LIMIT), '--json', 'databaseId,createdAt'],
] as const;

const rows = (output: string): readonly Record<string, unknown>[] | undefined => {
  const doc = jsonDocument(output);
  return Array.isArray(doc)
    ? doc.filter((one): one is Record<string, unknown> => one !== null && typeof one === 'object')
    : undefined;
};

/** One run's hunt, out of its downloaded documents: undefined when they expired, unread when it left none. */
async function huntIn(
  { id, at }: { readonly id: number; readonly at: string },
  root: string,
  ledger: Ledger,
  gh: Gh,
): Promise<Hunt | Finding | undefined> {
  const listed = await gh(
    ['api', `repos/{owner}/{repo}/actions/runs/${id}/artifacts?per_page=100`, '--jq', '.artifacts'],
    root,
  );
  const artifacts = listed.ok ? rows(listed.output) : undefined;
  if (artifacts === undefined) return refusedCall(ledger, `list the rounds of run ${id}`, listed);
  const left = artifacts.filter((one) => String(one['name']).startsWith(PREFIX));
  // A run whose every upload failed is a hunt nobody can read, not one that never was.
  if (left.length === 0) return unreadHunt(at);
  if (left.every((one) => one['expired'] !== false)) return undefined;
  const dir = await mkdtemp(join(tmpdir(), 'flake-hunt-rounds-'));
  try {
    const args = ['run', 'download', String(id), '--pattern', `${PREFIX}*`, '--dir', dir];
    const got = await gh(args, root);
    if (!got.ok) return refusedCall(ledger, `download the rounds of run ${id}`, got);
    const texts = await Promise.all(
      [...new Glob('**/*.json').scanSync(dir)].map((path) => Bun.file(join(dir, path)).text()),
    );
    return huntOf(
      at,
      texts.flatMap((text) => roundFrom(text) ?? []),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Every hunt of `main` whose rounds GitHub still holds, oldest first, the unreadable ones as such. */
export async function pastHunts(
  root: string,
  ledger: Ledger,
  gh: Gh,
  now: number = Date.now(),
): Promise<History> {
  const listed = await gh(RUNS, root);
  const runs = listed.ok ? rows(listed.output) : undefined;
  if (runs === undefined) {
    // Which hunts there were is what is not known: as if the newest of them could not be read.
    const hunts = [unreadHunt(new Date(now).toISOString())];
    return { hunts, findings: [refusedCall(ledger, 'list the hunts of main', listed)] };
  }
  const hunts: Hunt[] = [];
  const findings: Finding[] = [];
  for (const { databaseId, createdAt } of runs) {
    if (typeof databaseId !== 'number' || typeof createdAt !== 'string') continue;
    if (now - Date.parse(createdAt) > KEPT_DAYS * 86_400_000) continue;
    const hunt = await huntIn({ id: databaseId, at: createdAt }, root, ledger, gh);
    if (hunt === undefined) continue;
    if ('at' in hunt && 'orders' in hunt) hunts.push(hunt);
    else {
      findings.push(hunt);
      hunts.push(unreadHunt(createdAt));
    }
  }
  return { hunts: hunts.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)), findings };
}
