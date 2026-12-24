// The `contract-diff` gate step: the contract the code builds now against the one last committed.
// Split from `verify-checks.ts` (at its ceiling) so the baseline — which file counts as "published"
// — is decided in one place beside the step that reads it.

// why: Bun has no synchronous existence check for `applies`.
import { existsSync } from 'node:fs';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import type { Manifest } from '@ultimat3/manifest';
import { diffManifest, MANIFEST_FILENAME, verifyContract } from '@ultimat3/manifest';
import { DEFAULT_REMOTE, fetchFixFor } from './affected-base';
import { appManifest, readAppManifest } from './app-manifest';
import type { Runner } from './exec';
import { msg } from './messages';
import type { Finding } from './output';
import { findingFrom } from './output';
import { exposureReport } from './route-exposure';
import { gitOut, parsedManifest, publishedBaseline } from './verify-contract-base';
import type { StepOutcome, VerifyStep } from './verify-step';

type Env = Readonly<Record<string, string | undefined>>;

/** The published contract, and — whenever it is not HEAD's file — the line saying what it is. */
export interface CommittedManifest {
  readonly manifest?: Manifest;
  readonly notice?: string;
}

const file = MANIFEST_FILENAME;

/**
 * The commit whose manifest is published. A pull request in CI (`GITHUB_BASE_REF`) has the
 * rebaselined manifest committed at HEAD, so its baseline is the merge base with the target
 * branch. A shallow checkout (CI's: depth 1, the base fetched at depth 1) reaches no merge base, and
 * the fetched base ref itself is then the baseline — on a PR merge commit, its first parent. Only a
 * base that is not fetched at all falls back to HEAD and names the fetch. Everywhere else, HEAD.
 */
async function baselineRev(root: string, runner: Runner, env: Env) {
  const base = env['GITHUB_BASE_REF'];
  if (base === undefined || base === '') return { rev: 'HEAD' };
  const ref = `${DEFAULT_REMOTE}/${base}`;
  const notice = msg('cli.verify.contract.mergeBase', { file, ref });
  const sha = (await gitOut(root, runner, ['merge-base', 'HEAD', ref]))?.trim();
  if (sha !== undefined && sha !== '') return { rev: sha, notice };
  const tip = await gitOut(root, runner, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (tip !== undefined)
    return { rev: ref, notice: msg('cli.verify.contract.baseTip', { file, ref }) };
  return {
    rev: 'HEAD',
    notice: msg('cli.verify.contract.baseUnfetched', { ref, file, fix: fetchFixFor(ref) }),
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
  const { rev, notice: base } = await baselineRev(root, runner, env);
  const withBase = (notice: string): string => (base === undefined ? notice : `${base}\n${notice}`);
  const text = await gitOut(root, runner, ['show', `${rev}:./${file}`]);
  if (text !== undefined) {
    const manifest = parsedManifest(text);
    if (manifest === undefined)
      return { notice: withBase(msg('cli.verify.contract.notManifest', { file, rev })) };
    return base === undefined ? { manifest } : { manifest, notice: base };
  }
  const head = await gitOut(root, runner, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return {
    notice: withBase(
      head === undefined
        ? msg('cli.verify.contract.noCommit', { file })
        : msg('cli.verify.contract.uncommitted', { file, rev }),
    ),
  };
}

/** A breaking change is allowed — with a major bump. `verifyContract` is the one that decides. */
function contractFindings(before: Manifest, after: Manifest): readonly Finding[] {
  try {
    verifyContract({ before, after });
    return [];
  } catch (error) {
    return [{ ...findingFrom(error), at: MANIFEST_FILENAME }];
  }
}

/** `built` against the committed contract (`committedAppManifest`): the half that can be red. */
async function againstCommitted(
  root: string,
  runner: Runner,
  built: Manifest,
  env: Env = {},
): Promise<StepOutcome> {
  const { manifest, notice } = await committedAppManifest(root, runner, env);
  const broken = manifest === undefined ? [] : contractFindings(manifest, built);
  const exposed = await exposureReport(
    root,
    manifest === undefined ? [] : diffManifest(manifest, built).exposed,
  );
  return {
    // A page that opened reds nothing on `main`: a gate verdict getting stricter waits on `next`
    // (wiki/Stability.md). It is a FINDING all the same, and the first: a green step's `warnings`
    // are a count on the terminal and nothing at all in CI's summary, its findings print in both.
    ok: broken.length === 0,
    findings: [...exposed.findings, ...broken],
    ...(notice === undefined ? {} : { output: notice }),
    ...(exposed.warnings.length === 0 ? {} : { warnings: exposed.warnings }),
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
  const { manifest, notice } = await publishedBaseline(root, runner, env);
  if (manifest === undefined) return { ...outcome, output: notice };
  const exposed = await exposureReport(root, diffManifest(manifest, built).exposed);
  const said = new Set(outcome.findings.map((finding) => finding.cause));
  const broken = outcome.ok ? contractFindings(manifest, built) : [];
  const warnings = [
    ...new Set([
      ...(outcome.warnings ?? []),
      ...exposed.warnings,
      ...broken.map((one) => `${one.code} ${one.cause} — fix: ${one.fix}`),
    ]),
  ];
  return {
    ...outcome,
    findings: [
      ...outcome.findings,
      ...exposed.findings.filter((finding) => !said.has(finding.cause)),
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
