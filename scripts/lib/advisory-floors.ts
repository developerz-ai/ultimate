// Decide, per declared external dependency of a published package, whether its range admits a
// version an npm advisory names — its own, or one of its dependencies' through the range the
// dependency declares — and the smallest raised floor that admits none. Pure: the registry and the
// advisory database arrive as a `World`, so the decision is pinned by fixtures, never the network.

import type { LockPackages } from '../../packages/cli/src/advisory-lock';
import type { AcknowledgedAdvisory } from './advisory-acknowledged';
import { ScriptError } from './script-error';

/** One advisory against one package: `vulnerable` is a range `Bun.semver` reads. */
export interface Advisory {
  readonly id: string;
  readonly vulnerable: string;
}

/** What the registry says of a package: its versions, and each version's `dependencies`. */
export interface PackageFacts {
  readonly versions: readonly string[];
  readonly dependencies: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface World {
  readonly facts: (name: string) => PackageFacts | undefined;
  readonly advisories: (name: string) => readonly Advisory[];
}

/** One external range a published manifest declares. */
export interface Declaration {
  readonly manifest: string;
  readonly field: 'dependencies' | 'peerDependencies';
  readonly name: string;
  readonly range: string;
}

/** An advisory the range lets in: on the dependency itself, or on `package` reached `via` it. */
export interface Exposure {
  readonly advisory: string;
  readonly package: string;
  readonly via?: string;
}

export type FloorVerdict =
  | { readonly kind: 'clean'; readonly declaration: Declaration }
  | { readonly kind: 'unknown'; readonly declaration: Declaration }
  | {
      readonly kind: 'raise';
      readonly declaration: Declaration;
      readonly to: string;
      readonly exposures: readonly Exposure[];
    }
  | {
      readonly kind: 'unfloorable';
      readonly declaration: Declaration;
      readonly exposures: readonly Exposure[];
    }
  | Acknowledged<'acknowledged'>
  | (Acknowledged<'expired'> & { readonly today: string });

/** Unfloorable, every exposure named by a ledger row: inside its expiry, or past it. */
interface Acknowledged<Kind extends 'acknowledged' | 'expired'> {
  readonly kind: Kind;
  readonly declaration: Declaration;
  readonly exposures: readonly Exposure[];
  /** The rows that cover: live ones when acknowledged, the lapsed ones when expired. */
  readonly rows: readonly AcknowledgedAdvisory[];
}

/** The ledger and the day it is read on: `today` is `YYYY-MM-DD`, UTC, passed in — never read. */
export interface Acknowledgements {
  readonly rows: readonly AcknowledgedAdvisory[];
  readonly today: string;
  /** The ledger's text, so a finding's `edit` names the row's line; absent, line 1. */
  readonly source?: string;
  /** This repository's `bun.lock`, the floor a row stands on; `undefined` when it did not read. */
  readonly lock: LockPackages | undefined;
}

/** Does `row` speak for `exposure` of `declaration`? */
export const covers = (
  row: AcknowledgedAdvisory,
  declaration: Declaration,
  exposure: Exposure,
): boolean =>
  row.manifest === declaration.manifest &&
  row.dependency === declaration.name &&
  row.advisories.includes(exposure.advisory) &&
  row.via.includes(exposure.package);

/** The longest an acknowledgement may run: a row dated further out than this is not a decision. */
export const ACK_MAX_DAYS = 90;

const DAY_MS = 86_400_000;

/** The last day a row written on `today` may name: `ACK_MAX_DAYS` out, `YYYY-MM-DD`. */
export const lastAckDay = (today: string): string =>
  new Date(Date.parse(`${today}T00:00:00Z`) + ACK_MAX_DAYS * DAY_MS).toISOString().slice(0, 10);

/** A `YYYY-MM-DD` that is a real calendar day, as UTC milliseconds; else `undefined`. */
const utcDay = (text: string): number | undefined => {
  const at = Date.parse(`${text}T00:00:00Z`);
  return Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== text ? undefined : at;
};

/**
 * Why `row` acknowledges nothing on `today`, or `undefined` when it is live. The ledger carries no
 * date it was written on, so the bound is read from `today`: a row more than `ACK_MAX_DAYS` out is
 * refused the day it is written, and every day after until it comes inside the window.
 */
export function lapseOf(row: AcknowledgedAdvisory, today: string): string | undefined {
  const expires = utcDay(row.expires);
  const now = utcDay(today);
  if (expires === undefined) return `its expires ${row.expires} is not a YYYY-MM-DD calendar day`;
  if (now === undefined) return `the audit's day ${today} is not a YYYY-MM-DD calendar day`;
  if (expires < now) return `it expired ${row.expires}`;
  const days = Math.round((expires - now) / DAY_MS);
  if (days > ACK_MAX_DAYS) {
    return `its expires ${row.expires} is ${days} days after ${today}, more than ${ACK_MAX_DAYS} days out`;
  }
  return undefined;
}

/**
 * An unfloorable range, read against the ledger: acknowledged when every exposure has a live row,
 * expired when every one has a row but some only a lapsed one. One exposure no row names and the
 * range stays unfloorable — a new advisory is never acknowledged by an old row.
 */
function acknowledge(
  declaration: Declaration,
  exposures: readonly Exposure[],
  ack: Acknowledgements | undefined,
): FloorVerdict {
  const rows = (ack?.rows ?? []).filter((row) =>
    exposures.some((exposure) => covers(row, declaration, exposure)),
  );
  const live = rows.filter((row) => ack !== undefined && lapseOf(row, ack.today) === undefined);
  const coveredBy = (set: readonly AcknowledgedAdvisory[]): boolean =>
    exposures.every((exposure) => set.some((row) => covers(row, declaration, exposure)));
  if (rows.length > 0 && coveredBy(live)) {
    return { kind: 'acknowledged', declaration, exposures, rows: live };
  }
  if (rows.length > 0 && coveredBy(rows)) {
    const lapsed = rows.filter((row) => !live.includes(row));
    return { kind: 'expired', declaration, exposures, rows: lapsed, today: ack?.today ?? '' };
  }
  return { kind: 'unfloorable', declaration, exposures };
}

/** The three shapes a floor can be raised in without changing what the range means. */
const RAISABLE = /^([~^]?)(\d+)\.(\d+)\.(\d+)$/;

const stable = (version: string): boolean => /^\d+\.\d+\.\d+$/.test(version);

export const ascending = (versions: readonly string[]): string[] =>
  versions.filter(stable).sort((a, b) => Bun.semver.order(a, b));

/** Every advisory a version of `name` lets in — its own, and each dependency's through its range. */
function exposuresOf(name: string, version: string, world: World): Exposure[] {
  const own = world
    .advisories(name)
    .filter((advisory) => Bun.semver.satisfies(version, advisory.vulnerable))
    .map((advisory) => ({ advisory: advisory.id, package: name }));
  const deps = world.facts(name)?.dependencies[version] ?? {};
  const through = Object.entries(deps).flatMap(([dep, depRange]) => {
    const admitted = ascending(world.facts(dep)?.versions ?? []).filter((v) =>
      Bun.semver.satisfies(v, depRange),
    );
    return world
      .advisories(dep)
      .filter((advisory) => admitted.some((v) => Bun.semver.satisfies(v, advisory.vulnerable)))
      .map((advisory) => ({ advisory: advisory.id, package: dep, via: name }));
  });
  return [...own, ...through];
}

const unique = (exposures: readonly Exposure[]): Exposure[] => [
  ...new Map(exposures.map((e) => [`${e.advisory} ${e.package}`, e])).values(),
];

export function decideFloor(
  declaration: Declaration,
  world: World,
  ack?: Acknowledgements,
): FloorVerdict {
  const facts = world.facts(declaration.name);
  if (facts === undefined) return { kind: 'unknown', declaration };
  const versions = ascending(facts.versions);
  const admittedBy = (candidate: string): string[] =>
    versions.filter((v) => Bun.semver.satisfies(v, candidate));
  const exposedIn = (candidate: string): Exposure[] =>
    unique(admittedBy(candidate).flatMap((v) => exposuresOf(declaration.name, v, world)));

  const exposures = exposedIn(declaration.range);
  if (exposures.length === 0) return { kind: 'clean', declaration };
  const shape = RAISABLE.exec(declaration.range);
  if (shape === null) return acknowledge(declaration, exposures, ack);
  const [, operator = '', major = '', minor = '', patch = ''] = shape;
  const base = `${major}.${minor}.${patch}`;
  // Same major, and the same minor under 0.x: a caret on 0.y is a minor-wide range, so moving
  // past it would be a breaking change dressed as a security floor.
  const sameLine = (v: string): boolean =>
    v.split('.')[0] === major && (major !== '0' || v.split('.')[1] === minor);
  for (const version of versions) {
    if (Bun.semver.order(version, base) <= 0 || !sameLine(version)) continue;
    const candidate = `${operator}${version}`;
    if (exposedIn(candidate).length === 0) {
      return { kind: 'raise', declaration, to: candidate, exposures };
    }
  }
  return acknowledge(declaration, exposures, ack);
}

interface RawVulnerability {
  readonly package?: { readonly name?: unknown };
  readonly vulnerable_version_range?: unknown;
}

const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;

/** GitHub writes `>= 1.5.5, < 1.6.10`; `Bun.semver` reads `>=1.5.5 <1.6.10`. */
const semverRange = (raw: string): string =>
  raw.replace(/([<>=~^]+)\s+/g, '$1').replace(/\s*,\s*/g, ' ');

/** The GitHub advisory API's answer for `name`, narrowed to what `decideFloor` reads. */
export function parseAdvisories(name: string, body: readonly unknown[]): Advisory[] {
  return body.flatMap((entry) => {
    const advisory = asRecord(entry);
    const id = advisory?.['ghsa_id'];
    if (advisory === undefined || typeof id !== 'string' || advisory['withdrawn_at'] != null) {
      return [];
    }
    const vulnerabilities = Array.isArray(advisory['vulnerabilities'])
      ? (advisory['vulnerabilities'] as readonly RawVulnerability[])
      : [];
    const ranges = vulnerabilities
      .filter((v) => v.package?.name === name && typeof v.vulnerable_version_range === 'string')
      .map((v) => semverRange(v.vulnerable_version_range as string));
    return ranges.length === 0 ? [] : [{ id, vulnerable: ranges.join(' || ') }];
  });
}

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** One declaration's range rewritten in place, every other byte of the manifest kept. */
export function raiseManifest(
  source: string,
  field: Declaration['field'],
  name: string,
  from: string,
  to: string,
): string {
  const block = new RegExp(
    `("${literal(field)}"\\s*:\\s*\\{[^}]*?"${literal(name)}"\\s*:\\s*")${literal(from)}"`,
  );
  if (!block.test(source)) {
    throw new ScriptError({
      code: 'X_ADVISORY_MANIFEST_MOVED',
      cause: `the manifest no longer declares ${name} at ${from} in ${field}; it changed after the audit read it`,
      fix: 'bun run scripts/advisory-floors.ts --write',
    });
  }
  return source.replace(block, `$1${to}"`);
}
