// The `contract-diff` gate step: the contract the code builds now against the one last committed.
// Split from `verify-checks.ts` (at its ceiling) so the baseline — which file counts as "published"
// — is decided in one place beside the step that reads it.

// why: Bun has no synchronous existence check for `applies`.
import { existsSync } from 'node:fs';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { errorDocsUrl, renderFixShellArg } from '@ultimat3/core';
import type { Manifest, ManifestChange, ManifestDiff } from '@ultimat3/manifest';
import { diffManifest, MANIFEST_FILENAME, parseManifest, verifyContract } from '@ultimat3/manifest';
import { DEFAULT_REMOTE, fetchFixFor } from './affected-base';
import { appManifest, readAppManifest } from './app-manifest';
import type { Runner } from './exec';
import { msg } from './messages';
import type { Finding } from './output';
import { findingFrom } from './output';
import { exposureReport } from './route-exposure';
import { gitOut, publishedBaseline } from './verify-contract-base';
import { inCi } from './verify-skip-ceiling';
import type { StepOutcome, VerifyStep } from './verify-step';

type Env = Readonly<Record<string, string | undefined>>;

/** The published contract, and — whenever it is not HEAD's file — the line saying what it is. */
export interface CommittedManifest {
  readonly manifest?: Manifest;
  readonly notice?: string;
  /** The published base could not be read, or CI selected the tested HEAD itself. */
  readonly unread?: { readonly why: string; readonly fix: string };
}

const file = MANIFEST_FILENAME;

/**
 * The commit whose manifest is published. A pull request in CI (`GITHUB_BASE_REF`) has the
 * rebaselined manifest committed at HEAD, so its baseline is the merge base with the target
 * branch. A shallow checkout (CI's: depth 1, the base fetched at depth 1) reaches no merge base, and
 * the fetched base ref itself is then the baseline, on a PR merge commit, its first parent. An
 * unfetched base falls back to HEAD. CI also marks a resolved HEAD as unread: neither can judge
 * what this pull request broke. Everywhere else, HEAD.
 */
async function baselineRev(
  root: string,
  runner: Runner,
  env: Env,
): Promise<{ readonly rev: string } & Pick<CommittedManifest, 'notice' | 'unread'>> {
  const base = env['GITHUB_BASE_REF'];
  if (base === undefined || base === '') return { rev: 'HEAD' };
  const ref = `${DEFAULT_REMOTE}/${base}`;
  const notice = msg('cli.verify.contract.mergeBase', { file, ref });
  const unread = {
    why: msg('cli.verify.contract.selfCompared', { file }),
    fix: msg('cli.verify.contract.prRepair', { fetch: fetchFixFor(ref) }),
  };
  const head = (
    await gitOut(root, runner, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  )?.trim();
  const sha = (await gitOut(root, runner, ['merge-base', 'HEAD', ref]))?.trim();
  if (sha !== undefined && sha !== '')
    return { rev: sha, notice, ...(inCi(env) && sha === head ? { unread } : {}) };
  const tip = await gitOut(root, runner, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (tip !== undefined)
    return {
      rev: ref,
      notice: msg('cli.verify.contract.baseTip', { file, ref }),
      ...(inCi(env) && tip.trim() === head ? { unread } : {}),
    };
  const fix = fetchFixFor(ref);
  return {
    rev: 'HEAD',
    notice: msg('cli.verify.contract.baseUnfetched', { ref, file, fix }),
    unread: inCi(env) ? unread : { why: msg('cli.verify.contract.baseUnread', { ref, file }), fix },
  };
}

/**
 * The contract as last COMMITTED, never the working-tree file: `x manifest` and every `x g`
 * rewrite that one, so a breaking change diffed against it was green with no decision made (plan
 * 101 19a FX4). Inside a checkout with no file at the baseline (never committed, or no commit yet)
 * nothing is published, so there is no baseline. Outside a checkout (an unpacked tarball, a
 * container with no `.git`) the file on disk is the only contract there is.
 */
export async function committedAppManifest(
  root: string,
  runner: Runner,
  env: Env = {},
): Promise<CommittedManifest> {
  if ((await gitOut(root, runner, ['rev-parse', '--is-inside-work-tree'])) === undefined) {
    const notice = msg('cli.verify.contract.noCheckout', { file });
    const manifest = await readAppManifest(root);
    return manifest === undefined ? { notice } : { manifest, notice };
  }
  const { rev, notice: base, unread } = await baselineRev(root, runner, env);
  const withBase = (notice: string): string => (base === undefined ? notice : `${base}\n${notice}`);
  const text = await gitOut(root, runner, ['show', `${rev}:./${file}`]);
  if (text !== undefined) {
    const manifest = parseManifest(text);
    if (manifest === undefined) {
      const why = msg('cli.verify.contract.notManifest', { file, rev });
      if (base === undefined) return { notice: why };
      const fix = `git show ${renderFixShellArg(`${rev}:./${file}`, `<commit>:./${file}`)}`;
      return { notice: withBase(why), unread: unread ?? { why, fix } };
    }
    if (base === undefined) return { manifest };
    return { manifest, notice: base, ...(unread === undefined ? {} : { unread }) };
  }
  const head = await gitOut(root, runner, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return {
    ...(unread === undefined ? {} : { unread }),
    notice: withBase(
      head === undefined
        ? msg('cli.verify.contract.noCommit', { file })
        : msg('cli.verify.contract.uncommitted', { file, rev }),
    ),
  };
}

interface Judgement {
  readonly diff: ManifestDiff;
  /** The break nobody decided on. A breaking change is allowed with a major bump. */
  readonly broken: readonly Finding[];
  /** What the last release let pass and the next major refuses: said, and nothing goes red. */
  readonly deferred: readonly Finding[];
  /** A line per policy that moved in a way no manifest can judge: the two rules are the reader's. */
  readonly undecided: readonly string[];
}

/** `verifyContract` is the one that decides what is broken, and whether a major said so. */
function judge(before: Manifest, after: Manifest): Judgement {
  const diff = diffManifest(before, after);
  const undecided = (diff.undecided ?? []).map(({ path, detail }) =>
    msg('cli.verify.contract.notJudged', {
      why: `${path}: ${detail}`,
      fix: 'x policy list --json   # compare the two rules; if a caller is refused now, bump the major in package.json',
    }),
  );
  const deferred = waiting(diff.deferred ?? []);
  try {
    const { majorBumped } = verifyContract({ before, after });
    return majorBumped
      ? { diff, broken: [], deferred: [], undecided: [] }
      : { diff, broken: [], deferred, undecided };
  } catch (error) {
    // The cause tells the first break of ten operations and counts the rest; a script reads them all.
    const broken = {
      ...findingFrom(error),
      at: MANIFEST_FILENAME,
      meta: { changes: linesOf(diff.breaking) },
    };
    return { diff, broken: [broken], deferred, undecided };
  }
}

const linesOf = (changes: readonly ManifestChange[]) =>
  changes.map(({ path, detail }) => ({ path, detail }));

/** How many of the changes that wait a cause tells; `meta.changes` holds them all. */
const TOLD = 10;

/**
 * A finding and no warning, as `X_ROUTE_EXPOSED` is: a green step's warnings are a number on the
 * terminal and nothing in CI's summary, and nobody acts on a number before it is red.
 */
function waiting(changes: readonly ManifestChange[]): readonly Finding[] {
  if (changes.length === 0) return [];
  const told = changes.slice(0, TOLD).map(({ path, detail }) => `${path}: ${detail}`);
  const rest = changes.length > TOLD ? ` (+${changes.length - TOLD} more)` : '';
  const code = 'X_MANIFEST_BREAKING';
  return [
    {
      code,
      cause: msg('cli.verify.contract.deferred', {
        count: changes.length,
        changes: `${told.join('; ')}${rest}`,
      }),
      fix: msg('cli.verify.contract.deferredFix'),
      docs: errorDocsUrl(code),
      at: MANIFEST_FILENAME,
      meta: { changes: linesOf(changes) },
    },
  ];
}

/** `built` against the committed contract (`committedAppManifest`): the half that can be red. */
async function againstCommitted(
  root: string,
  runner: Runner,
  built: Manifest,
  env: Env = {},
): Promise<StepOutcome> {
  const { manifest, notice, unread } = await committedAppManifest(root, runner, env);
  const judged = manifest === undefined ? undefined : judge(manifest, built);
  const broken = judged?.broken ?? [];
  const exposed = await exposureReport(root, judged?.diff.exposed);
  const warnings = [
    ...exposed.warnings,
    ...(judged?.undecided ?? []),
    ...(unread === undefined ? [] : [msg('cli.verify.contract.notJudged', unread)]),
  ];
  return {
    // A page that opened reds nothing on `main`: a gate verdict getting stricter waits on `next`
    // (wiki/Stability.md). It is a FINDING all the same, and the first: a green step's `warnings`
    // are a count on the terminal and nothing at all in CI's summary, its findings print in both.
    ok: broken.length === 0,
    findings: [...exposed.findings, ...broken, ...(judged?.deferred ?? [])],
    ...(notice === undefined ? {} : { output: notice }),
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}

/**
 * `built` — the manifest the code describes now — against the committed contract, then against the
 * one published before this branch or push (`publishedBaseline`), whose break is a warning: it was
 * never compared, and a gate verdict getting stricter waits on `next` (wiki/Stability.md). A pull
 * request on GitHub already has its merge base as the first. `output` says what was compared.
 */
export async function contractDiffOutcome(
  root: string,
  runner: Runner,
  built: Manifest,
  env: Env = {},
): Promise<StepOutcome> {
  const outcome = await againstCommitted(root, runner, built, env);
  const pull = (env['GITHUB_BASE_REF'] ?? '') !== '';
  // A first notice means HEAD's own manifest was not there to compare: that is the answer.
  if (pull || outcome.output !== undefined) return outcome;
  const { manifest, notice, unread } = await publishedBaseline(root, runner, env);
  const baselineWarnings = [
    ...(outcome.warnings ?? []),
    ...(unread === undefined ? [] : [msg('cli.verify.contract.notJudged', unread)]),
  ];
  if (manifest === undefined)
    return {
      ...outcome,
      output: notice,
      ...(baselineWarnings.length === 0 ? {} : { warnings: [...new Set(baselineWarnings)] }),
    };
  const judged = judge(manifest, built);
  const exposed = await exposureReport(root, judged.diff.exposed);
  const said = new Set(outcome.findings.map((finding) => finding.cause));
  const broken = outcome.ok ? judged.broken : [];
  const warnings = [
    ...new Set([
      ...baselineWarnings,
      ...exposed.warnings,
      ...judged.undecided,
      ...broken.map((one) => `${one.code} ${one.cause} — fix: ${one.fix}`),
    ]),
  ];
  return {
    ...outcome,
    findings: [
      ...outcome.findings,
      ...[...exposed.findings, ...judged.deferred].filter((finding) => !said.has(finding.cause)),
    ],
    output: notice,
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}

export const contractDiffStep: VerifyStep = {
  name: 'contract-diff',
  summary: 'the published contract vs the manifest committed at HEAD (in CI: at the merge base)',
  // A BREAKING change against the committed manifest, and — said, not failed — a page that opened
  // to someone it refused (`route-exposure.ts`). Whether the committed
  // files are stale — `openapi.json` included — is the `manifest` step's, through the one check
  // `x manifest --check` runs (`manifest-staleness.ts`).
  applies: async (ctx) => existsSync(join(ctx.root, MANIFEST_FILENAME)),
  async run(ctx) {
    const { manifest } = await appManifest(ctx.root);
    return contractDiffOutcome(ctx.root, ctx.runner, manifest, ctx.env ?? Bun.env);
  },
};
