// The helpers that live in exactly one module, and the SHAPE of a second implementation of each —
// plus a second import PATH (`package-reexports.ts`: a package's value republished by another;
// `export-all.ts`: a blind `export *` that rule could not see through). Every row replaced copies
// that had already drifted — four HTML escape sets, three cookie readers, four `PgExecutor`s — and
// is enforced by `bun run flight-copies` (`X_HELPER_COPY`).

import { maskLiterals, stripComments } from '../../packages/core/src/source-mask';
import { exportAllViolations } from './export-all';
import type { Finding } from './log';
import { packageReexportViolations } from './package-reexports';
import { lineOf } from './source-scan';

export interface HelperSource {
  readonly at: string;
  readonly text: string;
}

/** Both views a rule may read: string contents blanked (`masked`) or kept (`stripped`). */
interface Views {
  readonly masked: string;
  readonly stripped: string;
}

export interface HelperHome {
  /** The exported name the copy should have imported. */
  readonly helper: string;
  /** The one module allowed to implement it. */
  readonly home: string;
  /** Offsets of every copy in a file — each rule decides which view it reads. */
  readonly find: (views: Views) => readonly number[];
  /** Modules besides `home` that may declare it, each with its reason beside the row. */
  readonly exempt?: readonly string[];
}

const offsets = (text: string, pattern: RegExp): number[] =>
  [...text.matchAll(pattern)].map((match) => match.index);

/** Offsets of `first` that have `second` within `window` characters after them. */
const near = (text: string, first: RegExp, second: RegExp, window: number): number[] =>
  offsets(text, first).filter((index) => second.test(text.slice(index, index + window)));

/**
 * FNV-1a's offset basis and prime, as VALUES: `0x811c_9dc5`, `2166136261` and `0x811C9DC5` are one
 * number, and a rule spelled on one of them reads straight past the other two.
 */
const FNV_CONSTANTS: ReadonlySet<number> = new Set([2_166_136_261, 16_777_619]);
const NUMERIC = /\b(?:0[xX][0-9a-fA-F_]+|\d[\d_]*)\b/g;
const fnvConstants = ({ masked }: Views): number[] =>
  [...masked.matchAll(NUMERIC)]
    .filter((match) => FNV_CONSTANTS.has(Number(match[0].replaceAll('_', ''))))
    .map((match) => match.index);

/** A replacement that WRITES `&amp;` — a map value or a replace argument — never one that reads it. */
const AMP_WRITTEN = /[:,]\s*(['"`])&amp;\1/g;

/** The `PgExecutor` method DECLARED (`;`), never implemented (`{`) — a test fake is the latter. */
const PG_EXECUTOR_METHOD =
  /\bquery\s*<\s*\w+\s*>\s*\(\s*\w+\s*:\s*string\s*,\s*\w+\s*:\s*readonly\s+unknown\s*\[\s*\]\s*\)\s*:\s*Promise\s*<\s*readonly\s+\w+\s*\[\s*\]\s*>\s*;/g;

/** A wildcard-grant test, in any quote: `.endsWith(':*')`. */
const WILDCARD_TEST = /\.endsWith\(\s*(['"`]):\*\1\s*\)/g;
/** What turns that test into a MATCHER: a prefix compare, or a read of the first segment. */
const GRANT_READ = /\.startsWith\s*\(|\bresourceOf\s*\(|\.split\(\s*(['"`]):\1\s*\)/;

/** Offsets of `first` with `second` within `window` characters on EITHER side. */
const around = (text: string, first: RegExp, second: RegExp, window: number): number[] =>
  offsets(text, first).filter((index) =>
    second.test(text.slice(Math.max(0, index - window), index + window)),
  );

/**
 * DER's long-form length, as three signals together: the high bit tested (`& 0x80`), the octet
 * count masked out (`& 0x7f`), and the length accumulated a whole byte per step. A varint shifts
 * by 7; TOTP's truncation masks `0x7f` but never tests `0x80`.
 */
const LONG_FORM_TEST = /&\s*(?:0x80|128)\b/gi;
const LENGTH_OCTETS = /&\s*(?:0x7f|127)\b/i;
const BYTE_ACCUMULATE = /\*\s*(?:256|0x100)\b|<<\s*8\b/i;
const derLengthWalks = (text: string): number[] =>
  around(text, LONG_FORM_TEST, LENGTH_OCTETS, 200).filter((index) =>
    BYTE_ACCUMULATE.test(text.slice(Math.max(0, index - 400), index + 400)),
  );

/** `Record<string, unknown>`, readonly or not: the type an "is this a keyed record" guard narrows to. */
const RECORD_TYPE = String.raw`(?:Readonly\s*<\s*)?Record\s*<\s*string\s*,\s*unknown\s*>(?:\s*>)?`;
/**
 * A one-parameter type guard whose WHOLE body is `typeof v === 'object' && v !== null`, with or
 * without `&& !Array.isArray(v)`: both variants, because the copies had drifted between them. The
 * narrowed type is the record literal or a local alias of it (`type Loose = Readonly<Record<…>>`),
 * never a domain type — `value is AdminRow` is a cast with a reason, and anything more in the body
 * (`&& 'kind' in v`) is a different predicate.
 */
const RECORD_GUARD = new RegExp(
  String.raw`\(\s*(\w+)\s*:\s*unknown\s*\)\s*:\s*\1\s+is\s+(${RECORD_TYPE}|[\w$]+)\s*(?:=>|\{\s*return)\s*typeof\s+\1\s*===\s*(['"\x60])object\3\s*&&\s*\1\s*!==\s*null\s*(?:&&\s*!\s*Array\s*\.\s*isArray\s*\(\s*\1\s*\)\s*)?[;})]`,
  'g',
);
const recordGuards = ({ stripped }: Views): number[] =>
  [...stripped.matchAll(RECORD_GUARD)]
    .filter(([, , type = '']) => {
      if (!/^[\w$]+$/.test(type)) return true;
      return new RegExp(String.raw`\btype\s+${type}\s*=\s*${RECORD_TYPE}\s*;`).test(stripped);
    })
    .map((match) => match.index);

export const HELPER_HOMES: readonly HelperHome[] = [
  { helper: 'fnv1a', home: 'packages/core/src/fnv1a.ts', find: fnvConstants },
  {
    helper: 'fingerprint',
    home: 'packages/core/src/canonical-json.ts',
    // UNKEYED: one argument. `CryptoHasher('sha256', key)` over canonicalJson is an HMAC —
    // `keyedFingerprint`, the persisted form, a different helper with its own reason to exist.
    find: ({ masked }) =>
      near(masked, /\bCryptoHasher\s*\(\s*[^,()]*\)/g, /\bcanonicalJson\s*\(/, 200),
  },
  {
    helper: 'contentHash',
    home: 'packages/render/src/render-static.ts',
    // `stripped`: the copy in `revalidated-response.ts` sat inside a template literal's `${…}`,
    // which the masked view blanks along with the string around it.
    find: ({ stripped }) => offsets(stripped, /\bhash\s*\.\s*xxHash32\s*\(/g),
  },
  {
    helper: 'escapeHtml',
    home: 'packages/core/src/html-escape.ts',
    find: ({ stripped }) => offsets(stripped, AMP_WRITTEN),
  },
  {
    helper: 'readCookie',
    home: 'packages/core/src/cookie.ts',
    // The `name=value` walk itself, decoded or not: the two tier-2 copies decoded in a helper
    // further down the file, so a rule demanding `decodeURIComponent` beside the split read past both.
    find: ({ stripped }) =>
      near(
        stripped,
        /\.split\(\s*(['"`]);\1\s*\)/g,
        /\.indexOf\(\s*(['"`])=\1\s*\)|\bdecodeURIComponent\s*\(/,
        300,
      ),
  },
  {
    helper: 'PgExecutor',
    home: 'packages/core/src/pg-executor.ts',
    find: ({ masked }) => [
      ...offsets(masked, /\b(?:interface|type)\s+PgExecutor\b/g),
      ...offsets(masked, PG_EXECUTOR_METHOD),
    ],
  },
  {
    helper: 'storeMode',
    home: 'packages/core/src/store-mode.ts',
    // `stripped`, so a scaffold TEMPLATE writing the ternary into a generated app is caught too.
    find: ({ stripped }) =>
      offsets(stripped, /\bresolveEnvironment\s*\([^)]*\)\s*===\s*(['"`])test\1\s*\?/g),
  },
  {
    helper: 'renderDeprecation',
    home: 'packages/core/src/deprecation.ts',
    // `stripped`: both signals are string CONTENTS — the RFC 8288 relation the successor link
    // carries, and RFC 9745's `@<unix seconds>` Date. action and query each carried a twin of it.
    find: ({ stripped }) => [
      ...offsets(stripped, /\brel\s*=\s*\\?["']?successor-version\b/g),
      ...offsets(stripped, /`@\$\{\s*Math\s*\.\s*floor\s*\(/g),
    ],
  },
  {
    helper: 'BUILD_ID_HEADER',
    home: 'packages/core/src/page-meta.ts',
    // `stripped`: the defect is the string. Four modules spelled it and `@ultimat3/http` made it
    // configurable besides, so a server could listen for a header no client of it sent. The meta
    // is the same spelling by construction (`BUILD_ID_HEADER = CLIENT_BUILD_META`), so one literal.
    find: ({ stripped }) => offsets(stripped, /(['"`])x-ultimate-build\1/g),
  },
  {
    helper: 'timingSafeEqual',
    home: 'packages/core/src/timing-safe-equal.ts',
    // `masked`: the accumulator is code, never a string. XOR of two strings' char codes is the
    // constant-time compare and nothing else; `cursor.ts` carried a private twin of it (plan 101
    // slice 02, K4), and a security primitive with two copies is one that drifts.
    find: ({ masked }) =>
      offsets(masked, /\.charCodeAt\s*\([^()]*\)\s*\^\s*[\w$.]+\.charCodeAt\s*\(/g),
  },
  {
    helper: 'grantCovers',
    home: 'packages/core/src/actor.ts',
    // `stripped`: the `':*'` is string contents. Three copies — policy's matcher, its grant index
    // and auth's API-key cut — read `billing:invoice:*` by its FIRST segment, so an invoice clerk
    // could issue refunds and a key could outreach its owner. Naming or collecting a wildcard
    // (`isWildcardScope`, the index's `push`) has no prefix read beside it and is not a copy.
    find: ({ stripped }) => around(stripped, WILDCARD_TEST, GRANT_READ, 160),
  },
  {
    helper: 'x509Spki',
    home: 'packages/core/src/der.ts',
    // `masked`: the walk is code. `@ultimat3/auth`'s SAML key and `@ultimat3/mail`'s SNS key each
    // carried a private DER reader until 31.0.0; a parser of network bytes with two copies is one
    // whose bounds check drifts.
    find: ({ masked }) => derLengthWalks(masked),
  },
  {
    helper: 'JsonValue',
    home: 'packages/schema/src/json-value.ts',
    // `masked`: a declaration is code. cli, manifest and render each restated the readonly union
    // until 31.0.0 (plan 101 D6); a re-export (`export type { JsonValue }`) is not a declaration.
    find: ({ masked }) => offsets(masked, /\b(?:type\s+JsonValue\s*=|interface\s+JsonValue\b)/g),
    // realtime's is the MUTABLE wire domain its local store writes into, and realtime does not
    // depend on schema. A held divergence, named here so it is a decision and not an oversight.
    exempt: ['packages/realtime/src/json.ts'],
  },
  {
    helper: 'isJsonObject',
    home: 'packages/core/src/json-object.ts',
    // `stripped`: `'object'` is string contents. Sixty-one modules hand-rolled it as `isRecord`
    // (and `isObject`, `isPlainObject`, `isAttrs`) before this row, half of them letting an array
    // through. A call site that means "an array too" says `Array.isArray(v) || isJsonObject(v)`.
    find: recordGuards,
    exempt: [
      // tier 0 below core: `core -> schema` is the declared edge, never the reverse.
      'packages/schema/src/sensitive.ts',
      // its one permitted import is `@ultimat3/cli` (`scripts/lib/tiers.ts`).
      'packages/create-ultimate/src/repro.ts',
      // lets an ARRAY through on purpose: a seal walk fails closed, never skipped.
      'packages/entity/src/sealed-repo.ts',
      // SOURCE of a shipped guard, run from `.x/cache/guards/` in an app whose resolution root is
      // not the CLI's: a generated guard imports types from `@ultimat3/cli` and no value at all.
      'packages/cli/src/templates/guard-fixture-in-image-scan.ts',
      'packages/cli/src/templates/guard-internal-href.ts',
    ],
  },
];

const finding = (file: HelperSource, rule: HelperHome, index: number): Finding => {
  const from = rule.home.startsWith('packages/core/')
    ? '@ultimat3/core'
    : rule.home.startsWith('packages/schema/')
      ? '@ultimat3/schema'
      : '@ultimat3/render/server';
  return {
    code: 'X_HELPER_COPY',
    cause: `${file.at}:${lineOf(file.text, index)} is a second ${rule.helper} — ${rule.home} is its one implementation, and copies of it had already drifted apart`,
    fix: `import { ${rule.helper} } from '${from}' and delete the local implementation in ${file.at}`,
    at: file.at,
  };
};

/**
 * One finding per helper per file, at its first copy, in source order: a basis and a prime two
 * lines apart are ONE FNV-1a, and the fix — import the helper, delete the local one — is per file.
 * A rule's own home is never reported.
 */
export function checkHelperHomes(file: HelperSource): readonly Finding[] {
  const views: Views = { masked: maskLiterals(file.text), stripped: stripComments(file.text) };
  const hits: { readonly rule: HelperHome; readonly index: number }[] = [];
  for (const rule of HELPER_HOMES) {
    if (rule.home === file.at || rule.exempt?.includes(file.at) === true) continue;
    const found = rule.find(views);
    if (found.length > 0) hits.push({ rule, index: Math.min(...found) });
  }
  return [
    ...hits.sort((a, b) => a.index - b.index).map((hit) => finding(file, hit.rule, hit.index)),
    ...packageReexportViolations(file),
    ...exportAllViolations(file),
  ];
}
