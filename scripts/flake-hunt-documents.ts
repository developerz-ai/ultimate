// The `--json` documents `flake-hunt.ts run` and `replay` wrote, read back by the commands after
// them. Each is checked to its last field before any of it is used: one that a killed job or another
// hand left in no such shape is a finding, and the others are read all the same.

import { renderFixShellArg } from '../packages/core/src/error-render';
import type { Order } from './flake-hunt-close';
import type { FailedTest } from './flake-hunt-parse';
import type { Replay } from './flake-hunt-replay';
import type { PassedFile } from './flake-hunt-reports';
import { isSeed, isSuite, type RoundDoc } from './flake-hunt-round';
import type { Finding } from './lib/log';

export interface Documents {
  readonly rounds: readonly RoundDoc[];
  readonly replays: readonly Replay[];
  readonly unreadable: readonly Finding[];
}

type Check = (value: unknown) => boolean;
/** A check for every field of `T`: one added to it and not here does not compile. */
type Shape<T> = { readonly [Field in keyof T]-?: Check };

const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
const shaped =
  <T>(shape: Shape<T>) =>
  (value: unknown): value is T => {
    const fields = fieldsOf(value);
    return Object.entries<Check>(shape).every(([name, holds]) => holds(fields[name]));
  };
const listOf =
  (holds: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(holds);

const text: Check = (value) => typeof value === 'string';
const whole: Check = (value) => Number.isInteger(value);
const seed: Check = (value) => typeof value === 'number' && isSeed(value);

const isRound = shaped<RoundDoc>({
  suite: isSuite,
  seed,
  round: whole,
  ok: (value) => typeof value === 'boolean',
  failures: listOf(shaped<FailedTest>({ file: text, test: text, excerpt: text })),
  passed: listOf(shaped<PassedFile>({ file: text, tests: listOf(text) })),
  findings: listOf(
    shaped<Finding>({
      code: text,
      cause: text,
      fix: text,
      at: (value) => value === undefined || text(value),
    }),
  ),
  rerun: text,
  tail: text,
});

const isReplay = shaped<Replay>({
  number: whole,
  title: text,
  mark: text,
  suite: isSuite,
  file: text,
  test: text,
  orders: listOf(
    shaped<Order>({ suite: isSuite, round: (value) => value === 'replay' || whole(value), seed }),
  ),
  recorded: listOf(seed),
  passedBefore: (value) => typeof value === 'boolean',
  red: listOf(shaped<Replay['red'][number]>({ seed, excerpt: text })),
  unread: listOf(seed),
});

async function dataOf(path: string): Promise<unknown> {
  try {
    return fieldsOf(JSON.parse(await Bun.file(path).text()))['data'];
  } catch {
    // No file, or no JSON: reported by the caller with every other document that is neither.
    return undefined;
  }
}

/** Each document by what its `data` holds. */
export async function readDocuments(paths: readonly string[]): Promise<Documents> {
  const rounds: RoundDoc[] = [];
  const replays: Replay[] = [];
  const unreadable: Finding[] = [];
  for (const path of paths) {
    const data = await dataOf(path);
    const replayed = fieldsOf(data)['replays'];
    if (isRound(data)) rounds.push(data);
    else if (Array.isArray(replayed) && replayed.every(isReplay)) replays.push(...replayed);
    else {
      const file = renderFixShellArg(path, '<round.json>');
      unreadable.push({
        code: 'X_FLAKE_HUNT_UNREADABLE',
        cause: `${path} is neither a round nor a replay document of flake-hunt`,
        fix:
          replayed === undefined
            ? `bun run scripts/flake-hunt.ts run --suite unit --json > ${file}`
            : `bun run scripts/flake-hunt.ts replay <round.json…> --json > ${file}`,
      });
    }
  }
  return { rounds, replays, unreadable };
}
