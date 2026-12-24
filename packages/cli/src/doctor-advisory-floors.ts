// `x doctor`'s advisory floors: a version the app's `bun.lock` resolves below the first release an
// npm advisory left behind, for the dependencies the framework brings and cannot floor itself.
// A warning and never the verdict (`X_BREAKING_ON_MAIN`); `scripts/advisory-floors.ts` is the
// framework-side half that raises the ranges it can.

import { errorDocsUrl } from '@ultimat3/core';
import type { LockPackages } from './advisory-lock';
import { lockPackages, overrideCommand, resolvedUnder, resolvedVersions } from './advisory-lock';
import type { Finding } from './output';
import { quoteArg } from './shell-quote';

export const ADVISORY_FLOOR_UNMET = 'X_ADVISORY_FLOOR_UNMET';

interface FloorFacts {
  readonly name: string;
  /** The lowest version every listed advisory left behind. */
  readonly floor: string;
  /** The first version the advisories name, where an older line is unaffected or patched apart. */
  readonly from?: string;
  readonly advisories: readonly string[];
}

/**
 * How a floored package reaches an app, which is what floors it: a range the app declares itself,
 * one a framework dependency does and whose patched release it admits (`bun update`), or one that
 * `under` declares and that stops short of the floor (`overrides`).
 */
export type AdvisoryFloor = FloorFacts &
  ({ readonly via: 'app' | 'transitive' } | { readonly via: 'override'; readonly under: string });

type OverrideFloor = Extract<AdvisoryFloor, { via: 'override' }>;

/**
 * As of 2026-12-23. `solid-js` is the app's own pin (`@ultimat3/ui` peered `^1.9.18`: the first
 * release asking for seroval `~1.6.11`). `source-map-js` and `immutable` arrive through `sass`,
 * `semver` through the Solid compiler's Babel, and each range admits the patched release.
 *
 * `parse5` is declared by `@solidjs/babel-plugin` at `^7.1.2`, patched only in 8.1.1, and loaded by
 * nothing: the plugin bundles its own copy (SECURITY.md), so the override moves no code.
 */
export const ADVISORY_FLOORS: readonly AdvisoryFloor[] = [
  {
    name: 'solid-js',
    floor: '1.9.18',
    advisories: ['GHSA-3qxh-p7jc-5xh6', 'GHSA-f86p-h4j2-7qgj', 'GHSA-9wx9-5pv9-3349'],
    via: 'app',
  },
  {
    name: 'source-map-js',
    floor: '1.2.2',
    advisories: ['GHSA-68fv-2mgg-jv7q'],
    via: 'transitive',
  },
  {
    name: 'immutable',
    floor: '5.1.8',
    advisories: ['GHSA-xvcm-6775-5m9r', 'GHSA-v56q-mh7h-f735'],
    via: 'transitive',
  },
  {
    name: 'semver',
    floor: '6.3.2',
    // The 5.x and 7.x lines are patched apart, at 5.7.3 and 7.8.6, and neither is the framework's.
    from: '6.0.0',
    advisories: ['GHSA-rfgr-cjwv-66j6'],
    via: 'transitive',
  },
  {
    name: 'parse5',
    floor: '8.1.1',
    from: '7.0.0',
    advisories: ['GHSA-wp8c-jm64-5g84'],
    via: 'override',
    under: '@solidjs/babel-plugin',
  },
];

/** The floor the codemod raises an app's `solid-js` to. */
export const SOLID_FLOOR = ADVISORY_FLOORS[0]?.floor ?? '1.9.18';

const isOverride = (row: AdvisoryFloor): row is OverrideFloor => row.via === 'override';

/** The root manifest's `overrides` that hold every floor no declared range admits; `x new` writes it. */
export const ADVISORY_OVERRIDES: Readonly<Record<string, Readonly<Record<string, string>>>> =
  ADVISORY_FLOORS.filter(isOverride).reduce<Record<string, Record<string, string>>>((all, row) => {
    all[row.under] = { ...all[row.under], [row.name]: `^${row.floor}` };
    return all;
  }, {});

/** The one command that brings `rows` to their floors: rows of one `via`, each under its floor. */
export function floorFix(rows: readonly AdvisoryFloor[]): string {
  const [first] = rows;
  if (first?.via === 'app') {
    return ['bun', 'add', '--exact', ...rows.map((r) => quoteArg(`${r.name}@${r.floor}`))].join(
      ' ',
    );
  }
  const overrides = rows.filter(isOverride);
  return overrides.length > 0
    ? overrideCommand(overrides.map((r) => ({ name: r.name, under: r.under, to: `^${r.floor}` })))
    : ['bun', 'update', ...rows.map((r) => quoteArg(r.name))].join(' ');
}

/**
 * What `bun.lock` resolves for this row below its floor, lowest first. An override row reads the
 * copy its dependent loads: the app's own `parse5` 7 is not the framework's to judge, nor would
 * the scoped override move it.
 */
function versionsBelow(packages: LockPackages, row: AdvisoryFloor): readonly string[] {
  const from = row.from;
  const resolved = isOverride(row)
    ? resolvedUnder(packages, row.under, row.name)
    : resolvedVersions(packages, row.name);
  return resolved
    .filter((version) => Bun.semver.order(version, row.floor) < 0)
    .filter((version) => from === undefined || Bun.semver.order(version, from) >= 0)
    .sort((a, b) => Bun.semver.order(a, b));
}

/**
 * The transitive packages `bun.lock` holds under a floor: `bun install` honours the lockfile, so
 * `x upgrade` names these to `bun update`, and an upgraded app is not left to `x doctor`'s warning.
 * Never an override row: `bun update` cannot reach that floor.
 */
export async function staleTransitiveFloors(
  root: string,
  floors: readonly AdvisoryFloor[] = ADVISORY_FLOORS,
): Promise<readonly string[]> {
  const packages = await lockPackages(root);
  if (packages === undefined) return [];
  return floors
    .filter((row) => row.via === 'transitive' && versionsBelow(packages, row).length > 0)
    .map((row) => row.name);
}

/** One warning per floor the lockfile resolves under, lowest resolved version named. */
export async function advisoryFloorFindings(
  root: string,
  floors: readonly AdvisoryFloor[] = ADVISORY_FLOORS,
): Promise<readonly Finding[]> {
  const packages = await lockPackages(root);
  if (packages === undefined) return [];
  const unmet = floors.flatMap((row) => {
    const lowest = versionsBelow(packages, row)[0];
    return lowest === undefined ? [] : [{ row, lowest }];
  });
  return unmet.map(({ row, lowest }) => ({
    code: ADVISORY_FLOOR_UNMET,
    cause: `bun.lock resolves ${row.name} ${lowest}${isOverride(row) ? ` under ${row.under}` : ''}, below ${row.floor}, the first release past ${row.advisories.join(', ')}`,
    // Only what this lockfile holds below its floor: `bun update` refuses the whole command when
    // one name it is given is not in bun.lock, and an app without `semver` 6 is an ordinary app.
    fix: floorFix(
      row.via === 'app' ? [row] : unmet.flatMap((u) => (u.row.via === row.via ? [u.row] : [])),
    ),
    docs: errorDocsUrl(ADVISORY_FLOOR_UNMET),
    at: 'bun.lock',
  }));
}
