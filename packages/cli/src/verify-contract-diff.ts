// The `contract-diff` gate step: the contract the code builds now against the one last committed.
// Split from `verify-checks.ts` (at its ceiling) so the baseline — which file counts as "published"
// — is decided in one place beside the step that reads it.

// why: Bun has no synchronous existence check for `applies`.
import { existsSync } from 'node:fs';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { errorDocsUrl } from '@ultimat3/core';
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
import type { Unread } from './verify-contract-self';
import { said, unreadFinding } from './verify-contract-self';
import { inCi } from './verify-skip-ceiling';
import type { StepOutcome, VerifyStep } from './verify-step';

type Env = Readonly<Record<string, string | undefined>>;

/** The published contract, and — whenever it is not HEAD's file — the line saying what it is. */
export interface CommittedManifest {
  readonly manifest?: Manifest;
  readonly notice?: string;
  /** Why CI could not read what was published, so nothing was compared with it. */
  readonly unread?: Unread;
}

const file = MANIFEST_FILENAME;

/** Where the published manifest is looked for, and why that is the commit under test itself. */
interface BaselineRev {
  readonly rev: string;
  readonly notice?: string;
  readonly self?: { readonly reason: 'baseIsHead' | 'baseUnfetched'; readonly at: string };
}

/**
 * The commit whose manifest is published. A pull request in CI (`GITHUB_BASE_REF`) has the
 * rebaselined manifest committed at HEAD, so its baseline is the merge base with the target
 * branch. A shallow checkout (CI's: depth 1, the base fetched at depth 1) reaches no merge base, and
 * the fetched base ref itself is then the baseline — on a PR merge commit, its first parent. Only a
 * base that is not fetched at all falls back to HEAD, names the fetch, and is `self`: that file is
 * the pull request's own, so the comparison finds nothing whatever was broken. So is, in CI, a base
 * that holds HEAD already. Everywhere else, HEAD.
 */
async function baselineRev(root: string, runner: Runner, env: Env): Promise<BaselineRev> {
  const base = env['GITHUB_BASE_REF'];
  if (base === undefined || base === '') return { rev: 'HEAD' };
  const ref = `${DEFAULT_REMOTE}/${base}`;
  const notice = msg('cli.verify.contract.mergeBase', { file, ref });
  const sha = (await gitOut(root, runner, ['merge-base', 'HEAD', ref]))?.trim();
  if (sha !== undefined && sha !== '') {
    const head = await gitOut(root, runner, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    const own = inCi(env) && sha === head?.trim();
    return { rev: sha, notice, ...(own ? { self: { reason: 'baseIsHead', at: ref } } : {}) };
  }
  const tip = await gitOut(root, runner, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (tip !== undefined)
    return { rev: ref, notice: msg('cli.verify.contract.baseTip', { file, ref }) };
  return {
    rev: 'HEAD',
    notice: msg('cli.verify.contract.baseUnfetched', { ref, file, fix: fetchFixFor(ref) }),
    self: { reason: 'baseUnfetched', at: ref },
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
    const manifest = await readAppManifest(root);
    const reason = manifest === undefined ? 'noCheckoutAlone' : 'noCheckout';
    return {
      ...(manifest === undefined ? {} : { manifest }),
      notice: msg(`cli.verify.contract.${reason}`, { file }),
      // On a laptop the file on disk is what the edit is measured against.
      ...(inCi(env) ? { unread: { reason, at: '' } } : {}),
    };
  }
  const { rev, notice: base, self } = await baselineRev(root, runner, env);
  const text = await gitOut(root, runner, ['show', `${rev}:./${file}`]);
  const manifest = text === undefined ? undefined : parseManifest(text);
  if (manifest !== undefined) {
    if (base === undefined) return { manifest };
    return { manifest, notice: base, ...(self === undefined ? {} : { unread: self }) };
  }
  const unread = unreadAt(rev, text, self);
  const why = unread === undefined ? await nothingAt(root, runner, rev) : said(unread).why;
  if (base === undefined) return { notice: why };
  return { notice: `${base}\n${why}`, ...(unread === undefined ? {} : { unread }) };
}

/** No manifest at `rev`, and `text` is the file there. Nothing published is no reason of its own. */
function unreadAt(
  rev: string,
  text: string | undefined,
  self: BaselineRev['self'],
): Unread | undefined {
  if (self !== undefined) return { reason: `${self.reason}Alone`, at: self.at };
  return text === undefined ? undefined : { reason: 'notManifest', at: rev };
}

async function nothingAt(root: string, runner: Runner, rev: string): Promise<string> {
  const head = await gitOut(root, runner, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return head === undefined
    ? msg('cli.verify.contract.noCommit', { file })
    : msg('cli.verify.contract.uncommitted', { file, rev });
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
  const warnings = [...exposed.warnings, ...(judged?.undecided ?? [])];
  return {
    // A page that opened reds nothing on `main`: a gate verdict getting stricter waits on `next`
    // (wiki/Stability.md). It is a FINDING all the same, and the first: a green step's `warnings`
    // are a count on the terminal and nothing at all in CI's summary, its findings print in both.
    ok: broken.length === 0,
    findings: [
      ...exposed.findings,
      ...broken,
      ...(judged?.deferred ?? []),
      // Outside of git the file on disk was compared, and may be the one that was published.
      ...(unread === undefined ? [] : [unreadFinding(unread, unread.reason === 'noCheckout')]),
    ],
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
  if (pull) return outcome;
  const { manifest, notice, unread } = await publishedBaseline(root, runner, env);
  // A first notice: HEAD has no manifest that can be read. What came before it may well have one, and
  // the two reasons that say HEAD's was read in its place are not so.
  const own = outcome.output;
  const itself = unread?.reason === 'oneCommit' || unread?.reason === 'defaultUnfetched';
  const untold =
    unread === undefined || (own !== undefined && itself)
      ? []
      : [unreadFinding(unread, manifest !== undefined)];
  if (own !== undefined && manifest === undefined && untold.length === 0) return outcome;
  const output = own === undefined ? notice : `${own}\n${notice}`;
  if (manifest === undefined) {
    return { ...outcome, findings: [...outcome.findings, ...untold], output };
  }
  const judged = judge(manifest, built);
  const exposed = await exposureReport(root, judged.diff.exposed);
  const said = new Set(outcome.findings.map((finding) => finding.cause));
  const broken = outcome.ok ? judged.broken : [];
  const warnings = [
    ...new Set([
      ...(outcome.warnings ?? []),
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
      ...untold,
    ],
    output,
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
