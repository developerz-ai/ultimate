// The rounds of the hunts GitHub still holds, read back out of their artifacts: what says how many
// orders of a suite have run since a test last failed. Only hunts of `main` that ended. A hunt proves
// something when every round of it is here and ran to its end; any other may hold a failure nobody saw.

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
  /** Every round `flake-hunt.yml` runs is here, and ran to its end: a test it does not name passed. */
  readonly proves: boolean;
  /** Each title a round of it failed under. */
  readonly failed: ReadonlySet<string>;
  /** The seeds its rounds ran under. One replayed by hand is one order. */
  readonly seeds: Readonly<Record<HuntSuite, readonly number[]>>;
}

export function huntOf(at: string, rounds: readonly RoundDoc[]): Hunt {
  const seedsOf = (suite: HuntSuite): readonly number[] =>
    rounds.filter((one) => one.suite === suite).map((one) => one.seed);
  return {
    at,
    proves: HUNT_SUITES.every((suite) =>
      HUNT_ROUNDS.every((n) =>
        rounds.some((one) => one.suite === suite && one.round === n && one.complete),
      ),
    ),
    failed: new Set(rounds.flatMap(titlesOf)),
    seeds: { unit: seedsOf('unit'), live: seedsOf('live') },
  };
}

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

/** One run's hunt, out of its downloaded documents: with none left to download it proves nothing. */
async function huntIn(
  { id, at }: { readonly id: number; readonly at: string },
  root: string,
  ledger: Ledger,
  gh: Gh,
): Promise<Hunt | Finding> {
  const listed = await gh(
    ['api', `repos/{owner}/{repo}/actions/runs/${id}/artifacts?per_page=100`, '--jq', '.artifacts'],
    root,
  );
  const artifacts = listed.ok ? rows(listed.output) : undefined;
  if (artifacts === undefined) return refusedCall(ledger, `list the rounds of run ${id}`, listed);
  const held = artifacts.some(
    (one) => String(one['name']).startsWith(PREFIX) && one['expired'] === false,
  );
  if (!held) return huntOf(at, []);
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

/** Every hunt of `main` in the days GitHub keeps its rounds: one that cannot be read proves nothing. */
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
    const hunts = [huntOf(new Date(now).toISOString(), [])];
    return { hunts, findings: [refusedCall(ledger, 'list the hunts of main', listed)] };
  }
  const hunts: Hunt[] = [];
  const findings: Finding[] = [];
  for (const { databaseId, createdAt } of runs) {
    if (typeof databaseId !== 'number' || typeof createdAt !== 'string') continue;
    if (now - Date.parse(createdAt) > KEPT_DAYS * 86_400_000) continue;
    const hunt = await huntIn({ id: databaseId, at: createdAt }, root, ledger, gh);
    if ('proves' in hunt) hunts.push(hunt);
    else {
      findings.push(hunt);
      hunts.push(huntOf(createdAt, []));
    }
  }
  return { hunts, findings };
}
