// The `exercise` key of `x.verify.json`: how many reached primitives the pass may leave `unproven`,
// as a ratio of the reached, and the verdict on a report against it. Absent is a WARNING naming the
// figure to write (an app that never opted in stays green on `main`); present, above it is red.
// The ratchet only falls: a figure under the floor is a warning naming the lower number.

import { errorDocsUrl, renderCauseValue } from '@ultimat3/core';
import type { ExerciseRecord, TenantProofFinding } from '@ultimat3/testing';
import { tenantProofWarnings } from '@ultimat3/testing';
import type { Finding } from './output';
import { LEAK_WARNING } from './output';

/** The floor's exercise key. Named once: the problem quotes it and the fix repairs it. */
export const EXERCISE_FIELD = 'exercise';

export interface ExerciseFloor {
  /** Unproven ÷ reached the pass may report, `0` to `1`. `x new` writes `0`; `x upgrade` the measured figure. */
  readonly unprovenMax?: number;
  /** Statements one primitive call may issue before the pass reports it (`@ultimat3/testing`'s X4). */
  readonly statementsMax?: number;
}

const KEYS = ['unprovenMax', 'statementsMax'] as const;

/** `{ "unprovenMax": 0.05, "statementsMax": 100 }`, or the problems — a typo covers nothing. */
export function readExerciseFloor(payload: Record<string, unknown> | undefined): {
  floor?: ExerciseFloor;
  problems: readonly string[];
} {
  const raw = payload?.[EXERCISE_FIELD];
  if (raw === undefined) return { problems: [] };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { problems: [`"${EXERCISE_FIELD}" is not an object of { "unprovenMax": ratio }`] };
  }
  const problems: string[] = [];
  const floor: { unprovenMax?: number; statementsMax?: number } = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'unprovenMax') {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) {
        floor.unprovenMax = value;
      } else {
        problems.push(
          `"${EXERCISE_FIELD}.unprovenMax" is ${JSON.stringify(value)}, which is not a ratio from 0 to 1`,
        );
      }
    } else if (key === 'statementsMax') {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) {
        floor.statementsMax = value;
      } else {
        problems.push(
          `"${EXERCISE_FIELD}.statementsMax" is ${JSON.stringify(value)}, which is not a whole number of statements`,
        );
      }
    } else {
      problems.push(`"${EXERCISE_FIELD}" names ${key}, which is not one of ${KEYS.join(', ')}`);
    }
  }
  return { ...(Object.keys(floor).length === 0 ? {} : { floor }), problems };
}

type Proven = Pick<ExerciseRecord, 'kind' | 'name' | 'outcome' | 'tenant' | 'crash' | 'scale'>;

/** The first proof that could not ask, with the reason it gave. */
const unprovenReason = (record: Proven): string | undefined => {
  for (const [proof, verdict] of [
    ['tenant', record.tenant],
    ['crash', record.crash],
    ['scale', record.scale],
  ] as const) {
    if (verdict?.verdict === 'unproven') return `${proof}: ${verdict.reason}`;
    // A leak by `x_users` alone is a warning on 33.x, and what 33.2.0 counted here still counts.
    if (verdict?.verdict === 'crossed' && verdict.unproven !== undefined) {
      return `${proof}: ${verdict.unproven}`;
    }
  }
  return undefined;
};

export interface UnprovenTally {
  readonly reached: number;
  readonly unproven: readonly {
    readonly name: string;
    readonly reason: string;
    /** The leak that is the reason: what the red names, and its fix. */
    readonly leak?: TenantProofFinding;
  }[];
  /** Unproven ÷ reached, rounded UP to 4 places so a written figure always holds its own run. */
  readonly figure: number;
}

export function unprovenTally(records: readonly Proven[]): UnprovenTally {
  const reached = records.filter((one) => one.outcome === 'reached');
  const unproven = reached.flatMap((one) => {
    const reason = unprovenReason(one);
    if (reason === undefined) return [];
    const leak = one.tenant?.verdict === 'crossed' ? tenantProofWarnings([one])[0] : undefined;
    return [{ name: `${one.kind} ${one.name}`, reason, ...(leak === undefined ? {} : { leak }) }];
  });
  // Integers first: `7 / 100 * 10_000` is 700.0000000000001 and ceil'd to 0.0701, over its own run.
  const units = reached.length === 0 ? 0 : Math.ceil((unproven.length * 10_000) / reached.length);
  return { reached: reached.length, unproven, figure: units / 10_000 };
}

/** `value` as `digits ÷ 10^scale`, read off its shortest decimal spelling (`0.07`, `1e-7`): exact. */
const decimal = (value: number): { readonly digits: bigint; readonly scale: bigint } => {
  const [mantissa = '0', exponent = '0'] = String(value).toLowerCase().split('e');
  const [whole = '0', fraction = ''] = mantissa.split('.');
  const scale = fraction.length - Number(exponent);
  const digits = BigInt(`${whole}${fraction}`);
  return scale < 0
    ? { digits: digits * 10n ** BigInt(-scale), scale: 0n }
    : { digits, scale: BigInt(scale) };
};

/**
 * `unproven ÷ reached > max`, in integers: `0.29 * 100` is 28.999999999999996 in floats, and a pass
 * exactly at the floor it wrote read red. Not money — a ratio — so a bigint holds the cross product.
 */
const aboveFloor = (unproven: number, reached: number, max: number): boolean => {
  const { digits, scale } = decimal(max);
  return BigInt(unproven) * 10n ** scale > digits * BigInt(reached);
};

/** How many records a finding or a warning names: the head is where to start. */
const NAMED = 3;

/**
 * One line for every primitive the tenant proof left `unjudged`: it read a framework table the
 * pass holds no row of another tenant in, so its clean answer says nothing there. Never red and
 * outside `unprovenMax` — the app cannot plant the row — and never silent.
 */
export function unjudgedWarnings(records: readonly Proven[]): readonly string[] {
  const open = records.flatMap((one) =>
    one.outcome === 'reached' &&
    one.tenant?.verdict === 'proven' &&
    one.tenant.unjudged !== undefined
      ? [`${one.kind} ${one.name} (${renderCauseValue(one.tenant.unjudged)})`]
      : [],
  );
  if (open.length === 0) return [];
  const rest = open.length > NAMED ? ` and ${String(open.length - NAMED)} more` : '';
  return [
    `exercise: the tenant proof did not judge ${String(open.length)} primitive(s): ${open.slice(0, NAMED).join(', ')}${rest} — test each with two tenants of your own; every reason is in .x/exercise.json`,
  ];
}

/** The verdict: red above a declared floor, a warning without one, a warning when it can fall. */
export function judgeUnproven(
  records: readonly Proven[],
  floor: ExerciseFloor | undefined,
): { readonly findings: readonly Finding[]; readonly warnings: readonly string[] } {
  const tally = unprovenTally(records);
  const count = `${String(tally.unproven.length)} of ${String(tally.reached)} reached primitive(s)`;
  const max = floor?.unprovenMax;
  const hold = `"${EXERCISE_FIELD}": { "unprovenMax": ${String(tally.figure)} }`;
  if (max === undefined) {
    return tally.unproven.length === 0
      ? { findings: [], warnings: [] }
      : {
          findings: [],
          warnings: [
            `exercise left ${count} unproven (${String(tally.figure)}): hold it with ${hold} in x.verify.json, 0 to require every proof`,
          ],
        };
  }
  if (aboveFloor(tally.unproven.length, tally.reached, max)) {
    // Leaks first, in their own words: a percentage alone would hide what the proof did find.
    const leaks = tally.unproven.filter((one) => one.leak !== undefined);
    const named = [...leaks, ...tally.unproven.filter((one) => one.leak === undefined)]
      .slice(0, NAMED)
      .map((one) =>
        one.leak === undefined
          ? `${one.name} (${renderCauseValue(one.reason)})`
          : `${LEAK_WARNING}${one.leak.code} ${one.leak.cause}`,
      )
      .join(', ');
    return {
      findings: [
        {
          code: 'X_EXERCISE_UNPROVEN_ABOVE_FLOOR',
          cause: `exercise left ${count} unproven, ${String(tally.figure)} of the reached; x.verify.json "${EXERCISE_FIELD}.unprovenMax" allows ${String(max)}: ${named}`,
          fix:
            leaks[0]?.leak?.fix ??
            'x exercise --json   # re-measures at the constant seed the gate runs (a floor from before 31.47.0 was measured under random seeds); each unproven record in .x/exercise.json names the proof and its reason: fix the seed helper or override it names, assuming no order between sized calls; the floor only falls',
          docs: errorDocsUrl('X_EXERCISE_UNPROVEN_ABOVE_FLOOR'),
          at: 'x.verify.json',
        },
      ],
      warnings: [],
    };
  }
  return tally.figure < max
    ? {
        findings: [],
        warnings: [
          `exercise left ${count} unproven (${String(tally.figure)}), under "${EXERCISE_FIELD}.unprovenMax" ${String(max)}: lower it to ${hold} in x.verify.json`,
        ],
      }
    : { findings: [], warnings: [] };
}
