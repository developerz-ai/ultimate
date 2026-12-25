// The X_* codes owned by @ultimat3/manifest. `x verify` raises these, so each fix line is a
// command the developer (or the agent) can run verbatim.

import { registerErrorCodes, renderFixShellArg, UltimateError } from '@ultimat3/core';

export const MANIFEST_ERROR_CODES = [
  'X_MANIFEST_DRIFT',
  'X_MANIFEST_BREAKING',
  'X_AGENTS_MD_MISSING',
  'X_AGENTS_MD_TOO_LARGE',
  'X_MANIFEST_FACT_INVALID',
] as const;

export type ManifestErrorCode = (typeof MANIFEST_ERROR_CODES)[number];

export const MANIFEST_ERROR_TITLES: Readonly<Record<ManifestErrorCode, string>> = {
  X_MANIFEST_DRIFT: 'x.manifest.json differs from the code',
  X_MANIFEST_BREAKING: 'a published contract was removed or narrowed',
  X_AGENTS_MD_MISSING: 'no AGENTS.md',
  X_AGENTS_MD_TOO_LARGE: 'AGENTS.md grew past its cap',
  X_MANIFEST_FACT_INVALID: 'a manifest fact is a number JSON cannot write back',
};

// Titles must be registered for format() to render the contract's first line. Every code above is
// owned here and none is borrowed, so the call is unconditional: a second package claiming one has
// to fail as X_ERROR_CODE_DUPLICATE, not quietly keep whichever title was registered first.
registerErrorCodes(
  Object.fromEntries(
    Object.entries(MANIFEST_ERROR_TITLES).map(([code, title]) => [code, { title }]),
  ),
  { owner: 'framework' },
);

// No `docs:` on the subclasses below. `UltimateError` fills it from `describeErrorCode(code).docs`,
// which is `@ultimat3/core`'s `errorDocsUrl(code)` — one page per code, served by the docs site. The `https://ultimate.dev/errors/<code>` links this file built until 9.x
// answered 404, host included, on every error it has ever thrown; restating the replacement here
// would be the same constant in eight places waiting to drift again.

/**
 * The committed `x.manifest.json` no longer matches the code. Drift means an agent reading
 * the manifest is reading a description of a program that no longer exists.
 */
export class ManifestDriftError extends UltimateError {
  constructor(input: { path: string; differences: readonly string[] }) {
    super({
      code: 'X_MANIFEST_DRIFT',
      cause: `${input.path} is stale: ${summarize(input.differences)}`,
      fix: 'x manifest',
    });
  }
}

/** The leading integer, plus one: `majorOf` compares nothing else, so `0.1.0` needs `1.0.0`. */
const nextMajor = (version: string): string => {
  const major = Number.parseInt(version.trim(), 10);
  return Number.isInteger(major) ? `${major + 1}.0.0` : '<next-major>.0.0';
};

/** One breaking change, and what it is of: `actions.publishPost` for `….output.title`. */
export interface BrokenChange {
  readonly of: string;
  readonly path: string;
  readonly detail: string;
  /** The base file is too old to say what moved (`diff-answer.ts`): no major repairs that. */
  readonly unsaid: boolean;
}

const REGENERATE_BASE =
  'x manifest   # on the base branch, without this change, and merge that x.manifest.json first: ' +
  'it says what the old one could not. Red after that too, bump the major in package.json';

/** What is told in full; the rest of what broke is named beside its count. */
const TOLD_IN_FULL = 10;

/** Everything that broke, each once: a fix that reaches one action of three is a red gate again. */
function named(changes: readonly BrokenChange[]): string {
  const byOwner = new Map<string, string[]>();
  for (const { of, path, detail } of changes) {
    byOwner.set(of, [...(byOwner.get(of) ?? []), `${path}: ${detail}`]);
  }
  const owners = [...byOwner];
  const full = owners
    .slice(0, TOLD_IN_FULL)
    .map(([, [first, ...more]]) => (more.length === 0 ? first : `${first} (+${more.length} more)`));
  const rest = owners.slice(TOLD_IN_FULL).map(([owner, lines]) => `${owner} (${lines.length})`);
  return `${full.join('; ')}${rest.length === 0 ? '' : `; and ${rest.join(', ')}`}`;
}

/**
 * A breaking contract change landed without a version bump.
 *
 * `from === to` is the guaranteed first-fire shape, not an edge case: the drift gate forces the
 * committed manifest to match the code in any green state, so both sides carry the same
 * `package.json` version and `from 0.1.0 to 0.1.0` reads as a comparison that moved when nothing
 * did. It gets a cause of its own.
 *
 * One fix, a 0.x app's included: the version moves first, then the manifest that records it.
 * `x manifest` alone never clears this. The other side of the comparison is a commit (HEAD, or a
 * pull request's merge base), and regenerating the file moves neither
 * (`errors-fix.test.ts` runs the line). A 0.x app is also told that `0.2.0` is not enough, because
 * `majorOf` compares leading integers only.
 *
 * The version is `package.json`'s (`app-manifest.ts`), never `app.config.ts`'s: `AppConfig` has no
 * such field, so an edit there fails typecheck.
 */
export class ManifestBreakingError extends UltimateError {
  constructor(input: { changes: readonly BrokenChange[]; from: string; to: string }) {
    const zeroMajor = input.from.trim().startsWith('0.')
      ? ' (from 0.x that is 1.0.0: a 0.x minor does not satisfy this gate)'
      : '';
    super({
      code: 'X_MANIFEST_BREAKING',
      cause:
        input.from === input.to
          ? `${input.changes.length} breaking change(s) against the committed x.manifest.json, ` +
            `with package.json unchanged at ${input.from}: ${named(input.changes)}`
          : `${input.changes.length} breaking change(s) from ${input.from} to ${input.to} ` +
            `with no major version bump: ${named(input.changes)}`,
      fix: input.changes.every(({ unsaid }) => unsaid)
        ? REGENERATE_BASE
        : `bun pm pkg set version=${renderFixShellArg(nextMajor(input.from), '<next-major>.0.0')} && x manifest   # the major bump in package.json, and the manifest that records it${zeroMajor} — or restore the removed contract`,
    });
  }
}

/**
 * `AGENTS.md` is absent. It is hand-written on purpose and is not generated, so the fix is
 * to write one — see the note in `agents-md.ts`.
 */
export class AgentsMdMissingError extends UltimateError {
  constructor(input: { path: string }) {
    super({
      code: 'X_AGENTS_MD_MISSING',
      cause: `${input.path} does not exist`,
      fix: `create ${input.path} by hand: stack, commands, conventions. Keep it short; facts live in x.manifest.json`,
    });
  }
}

/** `AGENTS.md` grew past its budget. A long context file measurably lowers task success. */
export class AgentsMdTooLargeError extends UltimateError {
  constructor(input: { path: string; bytes: number; maxBytes: number }) {
    super({
      code: 'X_AGENTS_MD_TOO_LARGE',
      cause: `${input.path} is ${input.bytes}B, over the ${input.maxBytes}B budget`,
      fix: 'move generated facts out of AGENTS.md and let x.manifest.json carry them',
    });
  }
}

/**
 * A number in the manifest body that JSON cannot write back as itself. `canonicalJson` hashes `NaN`,
 * `Infinity` and `-0` as those tokens and `JSON.stringify` writes them as `null` and `0`, so a
 * manifest built from one fails its own `verifyBuildId` the moment it is read back, and the
 * committed file reads as drift on every build. `path` is where in the body it sits.
 */
export class ManifestFactInvalidError extends UltimateError {
  constructor(input: { path: string; value: string }) {
    super({
      code: 'X_MANIFEST_FACT_INVALID',
      cause: `the manifest fact at ${input.path} is ${input.value}, which x.manifest.json would write as ${input.value === '-0' ? '0' : 'null'} — the file could never match its own buildId`,
      fix:
        input.value === '-0'
          ? `set the declaration that publishes ${input.path} to 0, then run x manifest`
          : `set the declaration that publishes ${input.path} to a finite number, then run x manifest`,
      meta: { path: input.path, value: input.value },
    });
  }
}

/** First three items plus a count — a message with 400 entries is a message nobody reads. */
function summarize(items: readonly string[]): string {
  if (items.length <= 3) return items.join('; ');
  return `${items.slice(0, 3).join('; ')} (+${items.length - 3} more)`;
}
