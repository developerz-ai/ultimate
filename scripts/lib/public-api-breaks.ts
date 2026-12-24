// The pure half of `scripts/public-api.ts`: the diff between the lock and the tree — each change
// classified compatible or breaking — which breaks a `BREAKING —` changelog entry declares, and the
// lock `--write` produces: everything but an undeclared break, which keeps reporting until declared.

import { timingSafeEqual } from '../../packages/core/src/timing-safe-equal';
import { BREAKING_ENTRY } from './changelog-format';
import type { Changelog } from './changelog-sections';
import { UNRELEASED } from './changelog-sections';
import type { ApiSymbol } from './public-api-compat';
import { classify, own } from './public-api-compat';
import { isConsumedOnly } from './public-api-consumed';
import type { ApiLock, ApiSnapshot } from './public-api-lock';
import { LOCK_FORMAT } from './public-api-lock';
import { withWidened } from './public-api-widened';

export interface ApiBreak {
  readonly kind: 'changed' | 'removed';
  readonly specifier: string;
  readonly name: string;
  /** What about it breaks a caller: `member \`x\` was removed`. */
  readonly why: string;
}

export interface ApiCompatible {
  readonly specifier: string;
  readonly name: string;
  /** What changed, and why no caller notices: `optional \`x\` added`. */
  readonly why: string;
}

export interface ApiDiff {
  readonly breaks: readonly ApiBreak[];
  /** Changed, and every caller of the recorded declaration still compiles. */
  readonly compatible: readonly ApiCompatible[];
  readonly added: readonly { readonly specifier: string; readonly name: string }[];
}

const sorted = <T>(record: Readonly<Record<string, T>>): [string, T][] =>
  Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

export function diffApi(lock: ApiSnapshot, tree: ApiSnapshot): ApiDiff {
  const breaks: ApiBreak[] = [];
  const compatible: ApiCompatible[] = [];
  const added: { specifier: string; name: string }[] = [];
  for (const [specifier, names] of sorted(lock)) {
    const now = own(tree, specifier) ?? {};
    for (const [name, recorded] of sorted(names)) {
      const current = own(now, name);
      if (current === undefined) {
        breaks.push({ kind: 'removed', specifier, name, why: 'it is no longer exported' });
        continue;
      }
      const judged = withWidened(specifier, name, recorded, current);
      const change = classify(judged, current, isConsumedOnly(specifier, name));
      if (change.kind === 'break')
        breaks.push({ kind: 'changed', specifier, name, why: change.why });
      else if (change.kind === 'compatible') compatible.push({ specifier, name, why: change.why });
    }
  }
  for (const [specifier, names] of sorted(tree)) {
    for (const [name] of sorted(names)) {
      if (own(own(lock, specifier), name) === undefined) added.push({ specifier, name });
    }
  }
  return { breaks, compatible, added };
}

/**
 * Each `BREAKING —` entry's text: a `- **BREAKING —**` line and the lines under it up to the next
 * item or heading; a `### BREAKING —` heading and everything up to the next heading.
 */
function breakingEntries(lines: readonly string[]): readonly string[] {
  const entries: string[][] = [];
  let open: 'item' | 'heading' | undefined;
  let current: string[] = [];
  for (const line of lines) {
    if (BREAKING_ENTRY.test(line)) {
      current = [line];
      entries.push(current);
      open = line.startsWith('#') ? 'heading' : 'item';
    } else if (line.startsWith('#') || (open === 'item' && line.startsWith('- '))) {
      open = undefined;
    } else if (open !== undefined) current.push(line);
  }
  return entries.map((entry) => entry.join('\n'));
}

/** `name` as a pattern matching only itself: every RegExp metacharacter escaped, `\` included. */
const escapeName = (name: string): string => name.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/**
 * Whether a `BREAKING —` entry names `name` (as a whole word), among the pending notes or in the
 * current version's own section — the two places a break on its way to a release is declared.
 */
export function declaredBreak(changelog: Changelog, version: string, name: string): boolean {
  const word = new RegExp(`(?:^|[^\\w$])${escapeName(name)}(?:[^\\w$]|$)`);
  return changelog
    .filter((section) => section.version === UNRELEASED || section.version === version)
    .some((section) => breakingEntries(section.lines).some((entry) => word.test(entry)));
}

/**
 * The lock as its version SHIPPED it: each entry's `released` symbol where the tree changed it
 * since, none where that release did not export it. What `diffApi` judges the tree against, so a
 * change undone before the release is no change at all.
 */
export function releasedView(entries: ApiSnapshot): ApiSnapshot {
  const view: Record<string, Record<string, ApiSymbol>> = {};
  for (const [specifier, names] of Object.entries(entries)) {
    const kept: Record<string, ApiSymbol> = {};
    for (const [name, symbol] of Object.entries(names)) {
      const { released, ...current } = symbol;
      if (released === null) continue;
      kept[name] = released ?? current;
    }
    if (Object.keys(kept).length > 0) view[specifier] = kept;
  }
  return view;
}

/**
 * The lock as the last `--write` recorded it: each entry's own symbol, `released` dropped. Where the
 * lock holds no release history, `shipped` (the release view, shapes re-read from the tags) stands.
 */
export function recordedView(entries: ApiSnapshot, shipped: ApiSnapshot): ApiSnapshot {
  const view: Record<string, Record<string, ApiSymbol>> = {};
  for (const [specifier, names] of Object.entries(entries)) {
    const kept: Record<string, ApiSymbol> = {};
    for (const [name, symbol] of Object.entries(names)) {
      const { released, ...current } = symbol;
      kept[name] =
        released === undefined ? (own(own(shipped, specifier), name) ?? current) : current;
    }
    view[specifier] = kept;
  }
  return view;
}

const keyOf = (one: { readonly specifier: string; readonly name: string }): string =>
  `${one.specifier}\u0000${one.name}`;

/**
 * Breaks judged against the RELEASE — only what shipped can break a caller, so a change undone
 * before it ships is none — and what was added or changed compatibly listed against what the lock
 * RECORDED, so a `--write` leaves nothing still to record. A change compatible with the release
 * that the record judges a break (`b?` recorded, swapped for `c?`) is listed by the release's why.
 */
export function diffSince(release: ApiSnapshot, recorded: ApiSnapshot, tree: ApiSnapshot): ApiDiff {
  const shipped = diffApi(release, tree);
  const now = diffApi(recorded, tree);
  const broken = new Set(shipped.breaks.map(keyOf));
  const listed = new Set(now.compatible.map(keyOf));
  const unrecorded = shipped.compatible.filter((one) => {
    const was = own(own(recorded, one.specifier), one.name);
    const is = own(own(tree, one.specifier), one.name);
    return (
      !listed.has(keyOf(one)) &&
      (was === undefined || is === undefined || !timingSafeEqual(was.hash, is.hash))
    );
  });
  return {
    breaks: shipped.breaks,
    compatible: [...now.compatible, ...unrecorded]
      .filter((one) => !broken.has(keyOf(one)))
      .sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0)),
    added: now.added,
  };
}

/** `symbol` as the tree has it, carrying what `shipped` was when it differs from it. */
function since(symbol: ApiSymbol, shipped: ApiSymbol | undefined): ApiSymbol {
  if (shipped === undefined) return { ...symbol, released: null };
  return timingSafeEqual(shipped.hash, symbol.hash) ? symbol : { ...symbol, released: shipped };
}

/**
 * The lock `--write` writes: the tree — compatible changes and declared breaks recorded — except an
 * undeclared break, which keeps what the baseline held so it goes on reporting. Every symbol it
 * writes has a shape (`public-api-breaks.test.ts` holds it to that). A declared break keeps what
 * shipped like any other change: it is not released until the bump, so undoing it breaks nothing.
 */
export function nextLock(
  baseline: ApiSnapshot | undefined,
  tree: ApiSnapshot,
  version: string,
  undeclared: readonly ApiBreak[],
  releasedAt?: string,
): ApiLock {
  // Between releases (the lock's version is still the tree's) each entry remembers what shipped;
  // a bump records the tree as the release it now is.
  const between = baseline !== undefined && releasedAt === version;
  const entries = new Map<string, Record<string, ApiSymbol>>();
  for (const [specifier, names] of Object.entries(tree)) {
    const shipped = own(baseline, specifier);
    entries.set(
      specifier,
      between
        ? Object.fromEntries(
            Object.entries(names).map(([name, one]) => [name, since(one, own(shipped, name))]),
          )
        : { ...names },
    );
  }
  for (const one of undeclared) {
    const recorded = own(own(baseline, one.specifier), one.name);
    if (recorded === undefined) continue;
    // Never written shapeless: a held entry whose shape no tag supplied is marked so, and a later
    // run need not go back to the tags for it (`publicApiReport` re-baselines a shapeless lock).
    const held: ApiSymbol =
      recorded.shape === undefined
        ? { hash: recorded.hash, shape: { kind: 'unrecorded' } }
        : recorded;
    entries.set(one.specifier, { ...(entries.get(one.specifier) ?? {}), [one.name]: held });
  }
  return { format: LOCK_FORMAT, version, entries: Object.fromEntries(entries) };
}
