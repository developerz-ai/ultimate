// How a lockfile takes a patched release of a package no published range floors — `bun update` where
// the dependent's range admits one, an `overrides` entry where it stops short — and whether a
// `bun.lock` already holds it. An acknowledged advisory stands on that floor
// (`advisory-acknowledged.ts`), so a lockfile without it is the finding. Pure.

import type { LockPackages, PackageOverride } from '../../packages/cli/src/advisory-lock';
import {
  overrideCommand,
  resolvedUnder,
  resolvedVersions,
} from '../../packages/cli/src/advisory-lock';
import { quoteArg } from '../../packages/cli/src/shell-quote';
import type { Declaration, Exposure, World } from './advisory-floors';
import { ascending } from './advisory-floors';

/** What floors one exposed package in a lockfile. */
export type LockFloor =
  | { readonly kind: 'update'; readonly name: string }
  | ({ readonly kind: 'override' } & PackageOverride)
  | { readonly kind: 'none'; readonly name: string };

/** The `appFix` of a row for a package no release of which is patched. */
export const NO_PATCH = 'none: no patched release';

/** Does an advisory of `name` read `version`? */
const advisedBy =
  (name: string, world: World) =>
  (version: string): boolean =>
    world.advisories(name).some((a) => Bun.semver.satisfies(version, a.vulnerable));

/** Every range `exposure`'s package is declared at: the declaration's own, or its dependents'. */
function rangesOf(declaration: Declaration, exposure: Exposure, world: World): readonly string[] {
  if (exposure.via === undefined) return [declaration.range];
  const facts = world.facts(exposure.via);
  return ascending(facts?.versions ?? [])
    .filter((version) => Bun.semver.satisfies(version, declaration.range))
    .flatMap((version) => facts?.dependencies[version]?.[exposure.package] ?? []);
}

function lockFloorOf(declaration: Declaration, exposure: Exposure, world: World): LockFloor {
  const { package: name, via: under } = exposure;
  const advised = advisedBy(name, world);
  const versions = ascending(world.facts(name)?.versions ?? []);
  const ranges = rangesOf(declaration, exposure, world);
  // `bun update` takes the highest release a range admits, so that one is the whole question.
  const tops = ranges.map((range) => versions.findLast((v) => Bun.semver.satisfies(v, range)));
  if (tops.length > 0 && tops.every((top) => top !== undefined && !advised(top))) {
    return { kind: 'update', name };
  }
  const past = versions.find(
    (v) =>
      tops.every((top) => top === undefined || Bun.semver.order(v, top) > 0) &&
      versions.every((other) => !Bun.semver.satisfies(other, `^${v}`) || !advised(other)),
  );
  // The newest release can be the advised one (a hijacked publish): the last clean release every
  // range admits is then the floor, held exactly so a lockfile refresh cannot leave it.
  const within = versions.findLast(
    (v) => !advised(v) && ranges.every((range) => Bun.semver.satisfies(v, range)),
  );
  const to = past === undefined ? within : `^${past}`;
  if (to === undefined) return { kind: 'none', name };
  return { kind: 'override', name, to, ...(under === undefined ? {} : { under }) };
}

/** One floor per exposed package, in the order the exposures name them. */
export const lockFloorsOf = (
  declaration: Declaration,
  exposures: readonly Exposure[],
  world: World,
): readonly LockFloor[] => [
  ...new Map(
    exposures.map((e) => [e.package, lockFloorOf(declaration, e, world)] as const),
  ).values(),
];

/** The one shell line that applies every floor; `undefined` when no release is patched. */
export function floorCommand(floors: readonly LockFloor[]): string | undefined {
  const overrides = floors.flatMap((f) => (f.kind === 'override' ? [f] : []));
  const updates = floors.flatMap((f) => (f.kind === 'update' ? [quoteArg(f.name)] : []));
  const steps = [
    ...(overrides.length > 0 ? [overrideCommand(overrides)] : []),
    ...(updates.length > 0 ? [`bun update ${updates.join(' ')}`] : []),
  ];
  return steps.length > 0 ? steps.join(' && ') : undefined;
}

/** Where each package's patched release is, as a cause says it. */
export function floorsSentence(floors: readonly LockFloor[]): string {
  const updates = floors.flatMap((f) => (f.kind === 'update' ? [f.name] : []));
  return [
    ...(updates.length > 0 ? [`${updates.join(', ')}: patched inside the declared range`] : []),
    ...floors.flatMap((f) => {
      if (f.kind === 'none') return [`${f.name}: no patched release`];
      if (f.kind !== 'override') return [];
      return f.to.startsWith('^')
        ? [`${f.name}: patched from ${f.to.slice(1)}, past the range declared for it`]
        : [`${f.name}: ${f.to} is the last release no advisory names`];
    }),
  ].join('; ');
}

/** The versions of `exposure`'s package this lockfile resolves that an advisory still names. */
export const advisedInLock = (
  exposure: Exposure,
  world: World,
  lock: LockPackages,
): readonly string[] =>
  (exposure.via === undefined
    ? resolvedVersions(lock, exposure.package)
    : resolvedUnder(lock, exposure.via, exposure.package)
  ).filter(advisedBy(exposure.package, world));
