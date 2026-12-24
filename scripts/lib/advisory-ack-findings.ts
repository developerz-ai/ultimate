// What the acknowledged-advisory ledger says of one audit: a range no row covers, a row whose
// lockfile floor is gone, a row past its expiry while its range is still unfloorable, and a row
// that covers nothing the audit found. Pure: the verdicts and the rows arrive as values, so each
// finding is pinned by a fixture.

import type { AcknowledgedAdvisory } from './advisory-acknowledged';
import type { Acknowledgements, Exposure, FloorVerdict, World } from './advisory-floors';
import { covers, lapseOf, lastAckDay } from './advisory-floors';
import {
  advisedInLock,
  floorCommand,
  floorsSentence,
  lockFloorsOf,
  NO_PATCH,
} from './advisory-floors-lock';
import type { Finding } from './log';
import { acknowledgedKey, acknowledgedLine } from './pin-tables';

export const LEDGER = 'scripts/lib/advisory-acknowledged.ts';

const rowName = (row: AcknowledgedAdvisory): string =>
  `the ${row.dependency} row (${row.manifest})`;

/** `edit <ledger>:<the row's dependency line> — `: the shape a fix opens with, at the place to edit. */
const editAt = (row: AcknowledgedAdvisory | undefined, source: string): string => {
  const line =
    row === undefined
      ? 0
      : acknowledgedLine(source, acknowledgedKey(row.manifest, row.dependency, row.expires));
  return `edit ${LEDGER}:${line === 0 ? 1 : line} —`;
};

/** The 1-based line the table opens on, where a first row is added; 1 when it cannot be placed. */
const tableLine = (source: string): number =>
  Math.max(1, source.split('\n').findIndex((l) => l.includes('const ADVISORY_ACKNOWLEDGED')) + 1);

const atOf = (verdict: FloorVerdict): string =>
  `${verdict.declaration.manifest} ${verdict.declaration.field}.${verdict.declaration.name}`;

/** Each exposure as a cause names it: the advisory, the package it is in, and what brings it. */
export const named = (exposures: readonly Exposure[]): string =>
  exposures
    .map((e) => `${e.advisory} in ${e.package}${e.via === undefined ? '' : ` via ${e.via}`}`)
    .join(', ');

const distinct = (values: readonly string[]): readonly string[] => [...new Set(values)];

/** The exposures this repository's lockfile resolves an advised version of, and could floor. */
function heldBack(
  verdict: Extract<FloorVerdict, { exposures: unknown }>,
  world: World,
  lock: NonNullable<Acknowledgements['lock']>,
): readonly Exposure[] {
  return verdict.exposures.filter(
    (exposure) =>
      advisedInLock(exposure, world, lock).length > 0 &&
      floorCommand(lockFloorsOf(verdict.declaration, [exposure], world)) !== undefined,
  );
}

/**
 * A live row acknowledges a range because the lockfile is the floor instead: one that resolves an
 * advised version with a patched release to move to, or that did not read, is red until it holds.
 */
export function unflooredFinding(
  verdict: Extract<FloorVerdict, { kind: 'acknowledged' }>,
  world: World,
  lock: Acknowledgements['lock'],
): Finding | undefined {
  const { name, range } = verdict.declaration;
  const cause = `${name}@${range} admits ${named(verdict.exposures)}, acknowledged in ${LEDGER} on this repository's lockfile being the floor, and bun.lock`;
  const base = { code: 'X_ADVISORY_UNFLOORABLE', at: atOf(verdict) };
  if (lock === undefined) {
    return { ...base, cause: `${cause} could not be read`, fix: 'bun install --lockfile-only' };
  }
  const held = heldBack(verdict, world, lock);
  const fix = floorCommand(lockFloorsOf(verdict.declaration, held, world));
  if (fix === undefined) return undefined;
  const resolved = distinct(
    held.flatMap((e) => advisedInLock(e, world, lock).map((v) => `${e.package} ${v}`)),
  );
  return { ...base, cause: `${cause} resolves ${resolved.join(', ')}`, fix };
}

const quoted = (values: readonly string[]): string =>
  `[${values.map((value) => `'${value}'`).join(', ')}]`;

/**
 * A range no release floors and no row covers. Two things clear it and the fix names both: the
 * ledger row — an edit, because the reason is a person's — and the command that floors a lockfile,
 * dropped when this repository's already is.
 */
export function unfloorableFinding(
  verdict: Extract<FloorVerdict, { kind: 'unfloorable' }>,
  world: World,
  ack: Acknowledgements | undefined,
): Finding {
  const { declaration, exposures } = verdict;
  const { manifest, name, range } = declaration;
  const floors = lockFloorsOf(declaration, exposures, world);
  const source = ack?.source ?? '';
  const row = ack?.rows.find((r) => r.manifest === manifest && r.dependency === name);
  const open = exposures.filter((e) => row === undefined || !covers(row, declaration, e));
  const advisories = distinct(open.map((e) => e.advisory));
  const via = distinct(open.map((e) => e.package));
  const expires = ack === undefined ? '<at most 90 days out>' : lastAckDay(ack.today);
  const edit =
    row === undefined
      ? `edit ${LEDGER}:${tableLine(source)} — add to ADVISORY_ACKNOWLEDGED { manifest: '${manifest}', dependency: '${name}', advisories: ${quoted(advisories)}, via: ${quoted(via)}, reason: '<why no app input reaches it>', appFix: ${JSON.stringify(floorCommand(floors) ?? NO_PATCH)}, expires: '${expires}' }`
      : `${editAt(row, source)} add ${advisories.join(', ')} to the advisories and ${via.join(', ')} to the via of ${rowName(row)}`;
  const held = ack?.lock === undefined ? exposures : heldBack(verdict, world, ack.lock);
  const command = floorCommand(lockFloorsOf(declaration, held, world));
  return {
    code: 'X_ADVISORY_UNFLOORABLE',
    at: atOf(verdict),
    cause: `${name}@${range} admits ${named(exposures)}, and no ${name} release on this line excludes it, so a lockfile is the only floor (${floorsSentence(floors)})`,
    fix: command === undefined ? edit : `${edit}; then: ${command}`,
  };
}

export function expiredFinding(
  verdict: Extract<FloorVerdict, { kind: 'expired' }>,
  source: string,
): Finding {
  const { name, range } = verdict.declaration;
  const lapsed = verdict.rows
    .map((row) => `${rowName(row)}: ${lapseOf(row, verdict.today) ?? `expires ${row.expires}`}`)
    .join('; ');
  return {
    code: 'X_ADVISORY_ACK_EXPIRED',
    at: atOf(verdict),
    cause: `${name}@${range} still admits ${verdict.exposures.map((e) => e.advisory).join(', ')} and no ${name} release floors them, but ${lapsed}: an acknowledgement is a decision with a date, and that date has passed or was never a bounded one. If bun outdated shows a ${name} release that raises the floor, bump it and delete the row instead`,
    fix: `${editAt(verdict.rows[0], source)} re-date ${verdict.rows.map(rowName).join(', ')} at most 90 days out, with the reason it still stands`,
  };
}

/**
 * Every row naming an advisory the audit did not find on its declaration — the dependency floors it
 * now, the range became raisable, or the declaration is gone. A declaration the audit could not
 * judge is never evidence: its row is left alone.
 */
export function staleFindings(
  verdicts: readonly FloorVerdict[],
  rows: readonly AcknowledgedAdvisory[],
  source: string,
): Finding[] {
  return rows.flatMap((row): Finding[] => {
    const verdict = verdicts.find(
      (v) => v.declaration.manifest === row.manifest && v.declaration.name === row.dependency,
    );
    if (verdict?.kind === 'unknown') return [];
    const exposures =
      verdict?.kind === 'unfloorable' ||
      verdict?.kind === 'acknowledged' ||
      verdict?.kind === 'expired'
        ? verdict.exposures
        : [];
    const idle = row.advisories.filter(
      (id) =>
        verdict === undefined ||
        !exposures.some((e) => e.advisory === id && covers(row, verdict.declaration, e)),
    );
    if (idle.length === 0) return [];
    const why =
      verdict === undefined
        ? `${row.manifest} no longer declares ${row.dependency}`
        : verdict.kind === 'raise'
          ? `a floor closes ${row.dependency}'s range now (${verdict.to}), and a raise is never acknowledged`
          : `the audit no longer finds ${idle.join(', ')} through ${row.dependency}`;
    return [
      {
        code: 'X_ADVISORY_ACK_STALE',
        at: `${LEDGER} ${row.manifest} ${row.dependency}`,
        cause: `${rowName(row)} acknowledges ${idle.join(', ')}, which covers nothing: ${why}`,
        fix:
          idle.length === row.advisories.length
            ? `${editAt(row, source)} delete ${rowName(row)}`
            : `${editAt(row, source)} remove ${idle.join(', ')} from ${rowName(row)}`,
      },
    ];
  });
}
