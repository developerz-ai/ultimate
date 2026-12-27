#!/usr/bin/env bun

// Enforce, as a ratchet, that a plain object literal typed `Record<…>` is never READ with a
// computed key that is not a string literal. `TABLE[name]` where `name` is data answers an
// `Object.prototype` member instead of `undefined`.
//
// THIRTEEN INSTANCES ACROSS FOUR SWEEPS, six of them fixed BEFORE this one, and the repair written
// out verbatim at `packages/storage/src/storage.ts:45-50` — and it kept coming back, which is the
// whole argument for a rule over a sweep. This sweep alone found:
//
//   `core/context.ts:203`   `useService('constructor')` answered the `Object` function, out of the
//                           function whose entire job is throwing `X_SERVICE_MISSING`.
//   `schema/errors.ts:120`  a `TypeError` thrown from INSIDE an error constructor, replacing the
//                           caller's own failure with one about the failure.
//   `ai/vector-scope.ts:59` plus a `__proto__` WRITE that silently widened a security scope.
//   `ui/fake-dom-fixture.ts:79` `querySelectorAll('[constructor]')` matched every element.
//   and `db/foreign-key.ts`, `cache/purge-fastly.ts`, `seo/images.ts`, `http/rate-limit.ts`,
//   three in `auth` and three in `admin/dev/`.
//
// The repairs, each with in-repo precedent: `Object.hasOwn(TABLE, key)` before the read, a `Map`,
// or a null-prototype table. `key in TABLE` is NOT one — `in` walks the same prototype chain the
// read does (`'constructor' in {}` is true), so it guarded nothing and is no longer accepted.
//
// WHAT COUNTS AS A TABLE: a `Record<…>` object literal, typed by annotation, by
// `Object.freeze<Record<…>>`, or by a trailing `satisfies Record<…>` / `as Record<…>`. A read is
// `TABLE[key]` or `TABLE?.[key]`.
//
// WHAT IS NOT REPORTED, recognised rather than pinned: a STRING LITERAL key (`TABLE['web']` cannot
// be `'constructor'` unless somebody typed it), a NULL-PROTOTYPE table — the TABLE, per declaration,
// never the file (`packages/i18n/src/catalog.ts` is fully null-prototyped and says why), a read
// guarded by `Object.hasOwn(TABLE, <the same key text>)` on the same line or the two above — a
// check on a different key guards nothing — and a WRITE — `out[key] = value` builds a table rather
// than reading one, and the prototype answer never reaches a caller.
//
//   bun run proto-index  ·  bun run scripts/proto-index.ts [--json]
//   bun run scripts/proto-index.ts --unpin <pkg>[,<pkg>]   # shrink the ratchet

import { renderFixShellArg } from '../packages/core/src/error-render';
import { maskLiterals } from '../packages/core/src/source-mask';
import type { SourceFile } from './boundaries';
import { corpus } from './lib/corpus';
import type { Finding } from './lib/log';
import type { PinTarget } from './lib/pin-edit';
import { pinRaiseFix, pinRaiseOf } from './lib/pin-edit';
import type { PinEditSpec } from './lib/pin-edit-main';
import { ratchetPinMain } from './lib/pin-edit-main';
import { PROTO_INDEX_PINS, PROTO_PINS_FILE } from './lib/proto-index-pins';
import type { PinTable, RatchetGap } from './lib/ratchet';
import { ratchetCheck, ratchetGaps } from './lib/ratchet';
import type { SiteProbe } from './lib/ratchet-sites';
import { leadSite, newSitesFirst, siteList } from './lib/ratchet-sites';
import { isTestPath, lineOf } from './lib/source-scan';

const SCRIPT = 'proto-index';

/** Where this ratchet's pins live: what its over finding's raise and `--write-pin` edit. */
export const PROTO_INDEX_PIN_TARGET: PinTarget = {
  script: 'scripts/proto-index.ts',
  file: PROTO_PINS_FILE,
  table: 'PROTO_INDEX_PINS',
};

const EXPLAIN = 'bun run scripts/proto-index.ts --explain --json lists every one';

/** `const X: Readonly<Record<K, V>> = {…}` — the annotation form, `Partial<>` and all. */
const ANNOTATED = /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*:\s*(?:Readonly<)?(?:Partial<)?Record\s*</g;

/** `const X = Object.freeze<Record<K, V>>({…})` — the form `frozen-records.ts` requires. */
const FROZEN =
  /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*Object\.freeze\s*<\s*(?:Readonly<)?(?:Partial<)?Record\s*</g;

/** `const X = {` — a literal whose `Record` type may arrive AFTER it, by `satisfies` or `as`. */
const LITERAL = /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g;

/** What follows a literal's closing brace when the literal is a `Record` by assertion. */
const TRAILING_RECORD = /^\s*(?:as|satisfies)\s+(?:Readonly\s*<\s*)?(?:Partial\s*<\s*)?Record\s*</;

/**
 * A table with no prototype to walk into. `packages/i18n/src/catalog.ts` is built this way on
 * purpose and its header says why — so the rule RECOGNISES the repair rather than pinning the file,
 * which is the difference between a rule that teaches the fix and one that records a debt.
 */
const NULL_PROTO = /Object\s*\.\s*create\s*\(\s*null\s*\)/;

/** `{ __proto__: null, … }` — the literal spelling of the same repair, first member only. */
const PROTO_MEMBER = /^\{\s*(?:\/\/[^\n]*\n\s*)*__proto__\s*:\s*null/;

/**
 * How far past a declaration its own initialiser is looked for. Long enough to reach the `=` and
 * the value across a Biome wrap, short enough that the NEXT declaration's is out of reach.
 */
const INITIALISER_WINDOW = 400;

/**
 * Whether the table declared at `from` builds ITSELF without a prototype.
 *
 * PER TABLE, and this was file-wide until 2026-09-06 — `NULL_PROTO.test(code)` emptied the whole
 * set, so ONE unrelated `Object.create(null)` anywhere in a file hid every `Record` literal read in
 * it, while the header, the `fix:` line and the wiki row all said a null-prototype TABLE. Measured
 * when it was narrowed: three of the four newly-visible reads were legitimately null-prototyped by
 * their own initialiser and stayed exempt (`packages/http/src/request.ts:32`,
 * `packages/schema/src/errors.ts:33`, `packages/cli/src/verify-tests.ts:269`), and the fourth was
 * real — `packages/schema/src/json-schema.ts:283` reads `DIALECTS[dialect]` on a caller-supplied
 * dialect at a public entry point.
 *
 * The BRACE ordering is what keeps a neighbour's doc comment out: the window runs FORWARD from the
 * declaration, and an `Object.create(null)` sitting after this table's own object literal belongs
 * to the next declaration, never to this one.
 */
const buildsWithoutPrototype = (code: string, from: number): boolean => {
  const window = code.slice(from, from + INITIALISER_WINDOW);
  // The INITIALISER, never the window: `Record<K, { a: number }>` puts an object TYPE in front of
  // the `=`, so the first `{` in the window belonged to the annotation and `PROTO_MEMBER` was
  // reading a type literal. No `=` in reach means no initialiser was seen at all, which must read
  // as "has a prototype" — the conservative direction, because the other one hides a real read.
  const assign = assignmentAt(window);
  if (assign === -1) return false;
  const initialiser = window.slice(assign + 1);
  const brace = initialiser.indexOf('{');
  const created = NULL_PROTO.exec(initialiser)?.index ?? -1;
  if (created !== -1 && (brace === -1 || created < brace)) return true;
  return brace !== -1 && PROTO_MEMBER.test(initialiser.slice(brace));
};

/**
 * The index of the declaration's own `=`, or `-1`. Depth-zero across `<>`, `()`, `[]` and `{}`, so
 * the `=` of a `Record<string, (x: number) => string>` default or a nested generic is not it; `==`,
 * `>=`, `<=`, `!=` and `=>` are excluded by the characters either side.
 */
const assignmentAt = (window: string): number => {
  let depth = 0;
  for (let index = 0; index < window.length; index += 1) {
    const char = window[index];
    if (char === '<' || char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === '>' || char === ')' || char === ']' || char === '}') {
      depth = Math.max(0, depth - 1);
    } else if (char === '=' && depth === 0) {
      const before = window[index - 1];
      const after = window[index + 1];
      if (!'=!<>'.includes(before ?? '') && after !== '=' && after !== '>') return index;
    }
  }
  return -1;
};

/** Every `Record<…>` object literal this file declares that has a prototype to walk into. */
export function recordTables(code: string): ReadonlySet<string> {
  const names = new Set<string>();
  for (const pattern of [ANNOTATED, FROZEN]) {
    for (const match of code.matchAll(pattern)) {
      if (buildsWithoutPrototype(code, match.index)) continue;
      names.add(match[1] as string);
    }
  }
  for (const match of code.matchAll(LITERAL)) {
    const brace = match.index + match[0].length - 1;
    const close = closingOf(code, brace, '{', '}');
    if (!TRAILING_RECORD.test(code.slice(close + 1))) continue;
    if (PROTO_MEMBER.test(code.slice(brace))) continue;
    names.add(match[1] as string);
  }
  return names;
}

export interface ProtoIndexSite {
  readonly path: string;
  readonly line: number;
  readonly table: string;
  /** The index expression, so the finding can quote it back. */
  readonly key: string;
}

/** The `closer` matching the `opener` at `open`, or the end of the file. */
const closingOf = (code: string, open: number, opener: string, closer: string): number => {
  let depth = 0;
  for (let index = open; index < code.length; index += 1) {
    const char = code[index] as string;
    if (char === opener) depth += 1;
    else if (char === closer) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return code.length;
};

/**
 * Whether what follows the `]` is an ASSIGNMENT — `=`, `+=`, `??=` — rather than a read. A write
 * builds the table; the prototype's answer is overwritten and never reaches a caller.
 * `===` and `==` are reads and stay reported.
 */
const isWrite = (tail: string): boolean =>
  /^(?:[+\-*/%|&^]|\*\*|<<|>>>?|\?\?|\|\||&&)?=[^=]/.test(tail);

const squeezed = (text: string): string => text.replace(/\s+/g, '');

/** The key with a trailing `as T` / `!` dropped: `T[k as K]` after `hasOwn(T, k)` is the same k. */
const keyExpression = (key: string): string =>
  key.replace(/(?:\s+as\s+[\w$.]+(?:<[^<>]*>)?|!)+$/, '');

/**
 * `Object.hasOwn(TABLE, KEY)` naming THIS read's key, on the same line or the two above it —
 * compared with whitespace squeezed out, so a Biome wrap is the same check. `KEY in TABLE` is not
 * accepted: `in` consults the prototype chain, which is the very answer the guard must refuse.
 */
const guarded = (context: string, table: string, key: string): boolean =>
  squeezed(context).includes(`Object.hasOwn(${table},${squeezed(keyExpression(key))})`);

/**
 * Every prototype-reachable read in one file, in source order.
 *
 * Read from `maskLiterals`' output — a string's contents blanked, every offset preserved — so a
 * scaffold template emitting `TABLE[kind]` inside a template literal is not read as this file's own
 * index, and a literal key is recognisable by the quote that survived the mask.
 */
export function scanProtoIndex(
  path: string,
  source: string,
  code: string = maskLiterals(source),
): readonly ProtoIndexSite[] {
  const tables = recordTables(code);
  const sites: ProtoIndexSite[] = [];
  for (const table of tables) {
    const use = new RegExp(`(?<![\\w$.])${RegExp.escape(table)}\\s*(?:\\?\\.\\s*)?\\[`, 'g');
    for (const match of code.matchAll(use)) {
      const open = match.index + match[0].length - 1;
      const close = closingOf(code, open, '[', ']');
      const key = code.slice(open + 1, close).trim();
      // A literal key cannot be `'constructor'` unless somebody typed it, and then it is a
      // deliberate read of a member that exists.
      if (/^['"`]/.test(key)) continue;
      if (isWrite(code.slice(close + 1).trimStart())) continue;
      const lineStart = code.lastIndexOf('\n', match.index) + 1;
      const twoAbove = Math.max(0, code.lastIndexOf('\n', Math.max(0, lineStart - 2)) - 160);
      if (guarded(code.slice(twoAbove, close), table, key)) continue;
      sites.push({ path, line: lineOf(code, match.index), table, key });
    }
  }
  return sites.sort((a, b) => a.line - b.line);
}

export type ProtoIndexGap = RatchetGap<ProtoIndexSite>;

export interface ProtoIndexInput {
  readonly files: readonly SourceFile[];
  readonly pins: PinTable;
}

/** The ratchet over fixture files: a package may hold what it is pinned at, may fall, never rise. */
export const checkProtoIndex = (input: ProtoIndexInput): readonly ProtoIndexGap[] =>
  ratchetGaps(
    input.files.flatMap((file) =>
      isTestPath(file.path)
        ? []
        : scanProtoIndex(file.path, file.source, maskLiterals(file.source)),
    ),
    input.pins,
    input.files.length > 0,
  );

const at = (site: ProtoIndexSite | undefined): string =>
  site === undefined ? '' : `${site.path}:${String(site.line)}`;

/**
 * EVERY read, never only the first: a package's first site is usually one its pin already holds,
 * and the read that took it over the pin is whichever was added last — which the tree cannot say.
 * With one site the fix names its guard outright; with several it says how many have to go.
 */
const overFinding = (gap: ProtoIndexGap): Finding => {
  const sites = gap.sites ?? (gap.first === undefined ? [] : [gap.first]);
  const listed = siteList(gap, (site) => `${at(site)} (${site.table}[${site.key}])`, EXPLAIN);
  const [only] = sites;
  const guard =
    sites.length === 1 && only !== undefined
      ? `guard the read at ${at(only)} with Object.hasOwn(${only.table}, ${only.key}) before indexing, or make ${only.table} a Map`
      : `guard ${String(gap.found - gap.pinned)} of the ${String(sites.length)} reads the cause lists — the one this change added — with Object.hasOwn(table, key) before indexing, or make that table a Map`;
  return {
    code: 'X_PROTO_CHAIN_INDEX',
    cause: `${gap.pkg} reads a Record object literal with a computed key in ${String(gap.found)} place(s) and is pinned at ${String(gap.pinned)} — ${listed} — and when that key is the string "constructor", "toString" or "__proto__" the answer is an Object.prototype member rather than undefined`,
    fix: `${guard}; if the table is deliberately prototype-free, build it with Object.create(null) and this rule stops reporting it; or ${pinRaiseFix(pinRaiseOf(PROTO_INDEX_PIN_TARGET, gap))}`,
    at: at(leadSite(gap)),
  };
};

const staleFinding = (gap: ProtoIndexGap): Finding => ({
  code: 'X_PROTO_CHAIN_INDEX_PIN_STALE',
  cause: `${gap.pkg} is pinned at ${String(gap.pinned)} prototype-reachable read(s) and has ${String(gap.found)} — the pin is above what this tree contains, so it would let ${String(gap.pinned - gap.found)} back in`,
  fix: `bun run scripts/proto-index.ts --unpin ${renderFixShellArg(gap.pkg, '<pkg>')}`,
  at: PROTO_PINS_FILE,
});

const unexplainedFinding = (gap: ProtoIndexGap): Finding => ({
  code: 'X_PROTO_CHAIN_INDEX_PIN_UNEXPLAINED',
  cause: `${gap.pkg} is pinned with a blank reason, so nothing records which of its ${String(gap.found)} prototype-reachable read(s) are keyed by a closed union and which are keyed by data — the pin holds nothing and the sites are reported`,
  fix: `grep -n ${renderFixShellArg(gap.pkg, '<pkg>')} ${PROTO_PINS_FILE}   # write in that row what ${gap.pkg}'s tables are keyed by and why that key cannot be "constructor" — or guard the reads with Object.hasOwn and run bun run scripts/proto-index.ts --unpin ${gap.pkg}`,
  at: PROTO_PINS_FILE,
});

const unscannedFinding = (): Finding => ({
  code: 'X_PROTO_CHAIN_INDEX_UNSCANNED',
  cause:
    'no source file was read, so every package reports zero and the ratchet enforces nothing — a glob that matches nothing reads exactly like a tree with no unguarded index in it',
  fix: "grep -n 'CORPUS_PATTERNS' scripts/lib/corpus.ts   # edit it so it matches this repo layout, then: bun run scripts/proto-index.ts",
  at: 'scripts/lib/corpus.ts',
});

export const protoIndexFindingFor = (gap: ProtoIndexGap): Finding =>
  gap.kind === 'over'
    ? overFinding(gap)
    : gap.kind === 'stale'
      ? staleFinding(gap)
      : gap.kind === 'unexplained'
        ? unexplainedFinding(gap)
        : unscannedFinding();

/** Every site in the tree, read off the shared corpus and its cached mask. */
export const protoIndexSites = async (root: string): Promise<readonly ProtoIndexSite[]> =>
  (await corpus(root, 'source')).flatMap((file) =>
    isTestPath(file.path) ? [] : scanProtoIndex(file.path, file.source, file.masked),
  );

const PROBE: SiteProbe<ProtoIndexSite> = {
  rescan: (path, source) => scanProtoIndex(path, source),
  line: (site) => site.line,
};

export const protoIndexGaps = async (root: string): Promise<readonly ProtoIndexGap[]> =>
  newSitesFirst(root, ratchetGaps(await protoIndexSites(root), PROTO_INDEX_PINS, true), PROBE);

/** What this rule contributes to `x verify`, through its own test file. */
export const protoIndexFindings = async (root: string): Promise<readonly Finding[]> =>
  (await protoIndexGaps(root)).map(protoIndexFindingFor);

const RATCHET: PinEditSpec<ProtoIndexSite> = {
  target: PROTO_INDEX_PIN_TARGET,
  script: SCRIPT,
  pinsFile: PROTO_PINS_FILE,
  pins: PROTO_INDEX_PINS,
  sites: protoIndexSites,
  findingFor: protoIndexFindingFor,
  probe: PROBE,
  clean: 'no package reads a Record object literal with an unguarded computed key above its pin',
};

/** The bare command's answer, for a caller in one process with the others (`preflight-ratchets.ts`). */
export const check = ratchetCheck(RATCHET);

if (import.meta.main) await ratchetPinMain(RATCHET);
