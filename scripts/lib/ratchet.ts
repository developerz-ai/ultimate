// The one per-package ratchet: sites grouped by package, compared against a pins table, answered
// as over / stale / unexplained / unscanned gaps — and `--unpin`, the edit a stale gap names. Eight
// guards each carried their own copy of all of it (a gap union, a `*PinnedFor`, a regex
// `apply*Unpin`, a counts walk, a two-branch main), and the copies had drifted: three read a pin's
// `reason` and five did not. What stays in a guard is what is its own — the scanner and the words.
// A guard grouped by PACKAGE (the default `groupOf`) admits a swap — one pinned site fixed, a new
// one added, the count unmoved — which a guard closes by grouping per site, as `secret-compare` does.

import type { KnownFlags, ScriptArgs } from './args';
import { flagBool, flagList, parseScriptArgs } from './args';
import type { Finding, ScriptResult } from './log';
import { report } from './log';
import type { SiteProbe } from './ratchet-sites';
import { newSitesFirst } from './ratchet-sites';
import { repoRoot } from './run';
import { refuseBoth } from './script-argv';
import { ScriptError } from './script-error';

/** A package's allowance: a bare count, or a count that must carry the sentence saying why. */
export type Pin = number | { readonly count: number; readonly reason: string };
export type PinTable = Readonly<Record<string, Pin>>;

export type GapKind = 'over' | 'stale' | 'unscanned' | 'unexplained';

export interface RatchetGap<S> {
  readonly kind: GapKind;
  readonly pkg: string;
  readonly found: number;
  readonly pinned: number;
  readonly first?: S;
  /**
   * EVERY site of an `over` gap, in scan order. `first` is the package's first site, which is
   * usually one the pin already allows: the site that took the package over its pin is whichever
   * was added last, and the tree alone cannot say which that is. A finding that names only `first`
   * sends its reader to a line that was never the problem, so a guard lists these instead.
   */
  readonly sites?: readonly S[];
  /**
   * How many of `sites`, from the front, are absent at the base ref — set by `newSitesFirst`
   * (`ratchet-sites.ts`) when a guard can re-scan one file and the checkout has the ref. Absent
   * means "not known", never "none".
   */
  readonly fresh?: number;
}

/** `packages/<pkg>/…` is `<pkg>`; anything else is its top directory (`scripts`, `examples`). */
export const packageOf = (path: string): string =>
  path.startsWith('packages/') ? (path.split('/')[1] ?? path) : (path.split('/')[0] ?? path);

/** A row that exists with a blank reason: its count is not honoured, and the gap says which row. */
export const pinIsBlank = (pkg: string, pins: PinTable): boolean => {
  if (!Object.hasOwn(pins, pkg)) return false;
  const pin = pins[pkg];
  return typeof pin === 'object' && pin.reason.trim() === '';
};

/** What `pkg` may hold today. Absent means zero, and so does a row with a blank reason. */
export const pinnedFor = (pkg: string, pins: PinTable): number => {
  if (!Object.hasOwn(pins, pkg) || pinIsBlank(pkg, pins)) return 0;
  const pin = pins[pkg];
  return typeof pin === 'number' ? pin : (pin?.count ?? 0);
};

/** Sites per package, for `--unpin` and for the number a maintainer wants when lowering one. */
export function siteCounts<S extends { readonly path: string }>(
  sites: readonly S[],
  groupOf: (site: S) => string = (site) => packageOf(site.path),
): Readonly<Record<string, number>> {
  // A `Map`: a package name is data, and `counts['constructor']` on a literal reads a prototype.
  const counts = new Map<string, number>();
  for (const site of sites) counts.set(groupOf(site), (counts.get(groupOf(site)) ?? 0) + 1);
  return Object.fromEntries(counts);
}

/**
 * The ratchet itself: a package may hold what it is pinned at, may fall, may never rise. `scanned`
 * false is a corpus that read nothing, which reads exactly like a clean tree — so it is a gap.
 */
export function ratchetGaps<S extends { readonly path: string }>(
  sites: readonly S[],
  pins: PinTable,
  scanned: boolean,
  groupOf: (site: S) => string = (site) => packageOf(site.path),
): readonly RatchetGap<S>[] {
  if (!scanned) return [{ kind: 'unscanned', pkg: '', found: 0, pinned: 0 }];
  const found = new Map<string, S[]>();
  for (const site of sites) {
    const pkg = groupOf(site);
    found.set(pkg, [...(found.get(pkg) ?? []), site]);
  }
  const gaps: RatchetGap<S>[] = [];
  for (const pkg of new Set([...found.keys(), ...Object.keys(pins)])) {
    const hits = found.get(pkg) ?? [];
    const pinned = pinnedFor(pkg, pins);
    // A blank reason waives nothing: reported in its own right, AND its count is not honoured.
    if (pinIsBlank(pkg, pins)) gaps.push({ kind: 'unexplained', pkg, found: hits.length, pinned });
    const first = hits[0];
    if (hits.length > pinned) {
      gaps.push({
        kind: 'over',
        pkg,
        found: hits.length,
        pinned,
        ...(first ? { first } : {}),
        sites: hits,
      });
    } else if (hits.length < pinned) {
      gaps.push({ kind: 'stale', pkg, found: hits.length, pinned });
    }
  }
  return gaps.sort((a, b) => (a.pkg < b.pkg ? -1 : a.pkg > b.pkg ? 1 : 0));
}

/**
 * The edit a stale gap names, performed on the pins file's TEXT: lower each named package to what
 * is measured, delete a row that reaches zero, and refuse to raise one. Both row shapes Biome
 * writes — `pkg: 3,` and `pkg: {\n count: 3,\n reason: '…',\n },` — and quoted keys, whose spelling
 * is captured and written back. `RegExp.escape`, never the raw key: `a.b` must not match `axb`.
 */
export async function applyUnpin(
  root: string,
  pinsFile: string,
  packages: readonly string[],
  counts: Readonly<Record<string, number>>,
  pins: PinTable,
): Promise<readonly string[]> {
  const path = `${root}/${pinsFile}`;
  let text = await Bun.file(path).text();
  const written: string[] = [];
  for (const pkg of packages) {
    const found = counts[pkg] ?? 0;
    if (found >= pinnedFor(pkg, pins)) continue;
    const key = `(?<q>['"]?)${RegExp.escape(pkg)}\\k<q>`;
    // A `// why:` may trail the row itself (`pin-raises` accepts it there): kept, never matched as
    // the end of the row — a flat pattern that wanted `,\n` lowered no row that carried one.
    const flat = new RegExp(`^(\\s*${key}:\\s*)\\d+,(?<why>(?:[ \\t]*//[^\\n]*)?)\\n`, 'm');
    // Comment lines may sit between the brace and the count: `pin-raises` asks for a `// why:`
    // on a raised row and accepts one inside it, and a row carrying one matched nothing here.
    const nested = new RegExp(`^(\\s*${key}:\\s*\\{\\s*(?://[^\\n]*\\n\\s*)*count:\\s*)\\d+,`, 'm');
    // One line (`{ count: 1, reason: '…' },`) or wrapped, with the brace closing on its own line.
    const whole = new RegExp(`^\\s*${key}:\\s*\\{(?:[^\\n]*\\},|[\\s\\S]*?\\n\\s*\\},)\\n`, 'm');
    const before = text;
    if (flat.test(text)) {
      text =
        found === 0 ? text.replace(flat, '') : text.replace(flat, `$1${String(found)},$<why>\n`);
    } else if (nested.test(text)) {
      text = found === 0 ? text.replace(whole, '') : text.replace(nested, `$1${String(found)},`);
    }
    if (text !== before) written.push(`${pkg} -> ${String(found)}`);
  }
  if (written.length > 0) await Bun.write(path, text);
  return written;
}

/** What a guard supplies: its scanner over the tree, its words, and where its pins live. */
export interface RatchetSpec<S extends { readonly path: string }> {
  readonly script: string;
  readonly pinsFile: string;
  readonly pins: PinTable;
  readonly sites: (root: string) => Promise<readonly S[]>;
  readonly findingFor: (gap: RatchetGap<S>) => Finding;
  readonly clean: string;
  readonly groupOf?: (site: S) => string;
  /** The guard's single-file scan, when it has one: an `over` gap then lists its new sites first. */
  readonly probe?: SiteProbe<S>;
  /**
   * The pin rows one `--unpin` name stands for. Absent, a name is its own row — a package. A guard
   * pinned per SITE maps a file path to every row of that file, because a site key carries spaces
   * and commas no command line splits cleanly.
   */
  readonly unpinRows?: (name: string, pins: PinTable) => readonly string[];
}

/** What every ratchet takes. Read here, never in the guard's own file, so it is declared. */
export const RATCHET_FLAGS = {
  names: ['explain', 'unpin'],
  values: ['unpin'],
} satisfies KnownFlags;

/** The two things a guard's command does: report the ratchet, or `--unpin` it. */
export async function ratchetMain<S extends { readonly path: string }>(
  spec: RatchetSpec<S>,
): Promise<never> {
  const args = parseScriptArgs(Bun.argv.slice(2), RATCHET_FLAGS);
  return report(await ratchetResult(spec, args, repoRoot()), args.json);
}

/** No flag at all: the report itself. */
const PLAIN: ScriptArgs = { positionals: [], flags: new Map(), json: true, argv: [] };

/** What the guard's bare command reports over a root: what `preflight-ratchets.ts` runs by name. */
export const ratchetCheck =
  <S extends { readonly path: string }>(spec: RatchetSpec<S>) =>
  (root: string): Promise<ScriptResult> =>
    ratchetResult(spec, PLAIN, root);

/** What `ratchetMain` reports for `args` over `root` — the whole command, minus argv and the exit. */
export async function ratchetResult<S extends { readonly path: string }>(
  spec: RatchetSpec<S>,
  args: ScriptArgs,
  root: string,
): Promise<ScriptResult> {
  let sites: readonly S[];
  try {
    sites = await spec.sites(root);
  } catch (error) {
    // `X_CORPUS_UNSCANNED`, reported on the same three lines as any finding and never exit 0.
    if (!(error instanceof ScriptError)) throw error;
    return { ok: false, script: spec.script, summary: 'refused', findings: [error.toFinding()] };
  }
  const counts = siteCounts(sites, spec.groupOf);
  const named = flagList(args, 'unpin');
  if (named.length > 0 && flagBool(args, 'explain'))
    refuseBoth(args.argv, ['unpin', 'explain'], 'explain');
  const unpin =
    spec.unpinRows === undefined
      ? named
      : named.flatMap((name) => spec.unpinRows?.(name, spec.pins) ?? []);
  if (named.length > 0) {
    // A name no row answers to is a typo, or a row already gone: never "at its count".
    const rowless = named.filter(
      (name) =>
        (spec.unpinRows?.(name, spec.pins) ?? [name]).filter((row) => Object.hasOwn(spec.pins, row))
          .length === 0,
    );
    const lowered = await applyUnpin(root, spec.pinsFile, unpin, counts, spec.pins);
    const unknown =
      rowless.length === 0 ? [] : [`${spec.pinsFile} holds no pin named ${rowless.join(', ')}`];
    return {
      ok: true,
      script: spec.script,
      summary:
        lowered.length === 0
          ? `nothing to lower — ${unknown[0] ?? 'every named package is already at what this tree measures'}`
          : [`lowered ${String(lowered.length)} pin(s): ${lowered.join(', ')}`, ...unknown].join(
              '; ',
            ),
      findings: [],
    };
  }
  const measured = ratchetGaps(sites, spec.pins, true, spec.groupOf);
  const gaps =
    spec.probe === undefined ? measured : await newSitesFirst(root, measured, spec.probe);
  return {
    ok: gaps.length === 0,
    script: spec.script,
    summary:
      gaps.length === 0
        ? spec.clean
        : `${String(gaps.length)} package(s) off the ${spec.script} ratchet`,
    findings: gaps.map(spec.findingFor),
    // `--explain` lists every site: the number a maintainer wants before lowering a pin.
    data: { counts, ...(flagBool(args, 'explain') ? { sites } : {}) },
  };
}
