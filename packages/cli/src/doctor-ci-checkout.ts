// `x doctor` on the app's own CI: a workflow that runs the gate over a checkout of one commit leaves
// `contract-diff` nothing to compare with. The step says so on every run; this names the file and
// the line before the next one, and `x upgrade` prints it with the installed doctor's warnings.

// why: a worktree's `.git` is a file, and Bun.file cannot tell that either kind exists.
import { existsSync } from 'node:fs';
// why: Bun exposes no path-join or dirname primitive.
import { dirname, join } from 'node:path';
import { errorDocsUrl, singleLine } from '@ultimat3/core';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import { t } from '@ultimat3/schema';
import type { ShallowGateJob } from './ci-gate-jobs';
import { actionRuns, shallowGateJobs } from './ci-gate-jobs';
import type { Finding } from './output';
import { posixRelative } from './posix-path';
import { quoteArg } from './shell-quote';
import { parseJson } from './upgrade-registry';
import { BASE_FETCH } from './verify-contract-self';

const PACKAGE = t.object({ scripts: t.optional(t.record(t.string)) });

/**
 * The step to paste, in the folder of the checkout it is for. A private repository answers no fetch
 * without a token, and the one a checkout did not keep reaches this step alone.
 */
function fetchStep({ folder, credential }: ShallowGateJob): string {
  if (folder === undefined && !credential) return `- run: ${BASE_FETCH}`;
  const at = folder === undefined ? '' : `working-directory: ${JSON.stringify(folder)}, `;
  return credential
    ? `- { ${at}env: { GH_TOKEN: "\${{ github.token }}" }, run: "git config credential.helper '!gh auth git-credential' && ${BASE_FETCH}" }`
    : `- { ${at}run: "${BASE_FETCH}" }`;
}

/** The repository `root` is in, or `root` where nothing above it is one. */
function repositoryOf(root: string): string {
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return root;
  }
}

const read = (path: string): Promise<string> =>
  Bun.file(path)
    .text()
    .catch(() => '');

/** A file no YAML reader takes is one GitHub runs nothing of. */
const parsed = (text: string): unknown => {
  try {
    return Bun.YAML.parse(text);
  } catch {
    return undefined;
  }
};

/** What each local action the repository holds runs, by the `uses:` that names it. */
async function localActions(repository: string): Promise<ReadonlyMap<string, string>> {
  const actions = new Map<string, string>();
  const glob = new Bun.Glob('.github/**/action.{yml,yaml}');
  for (const path of glob.scanSync({ cwd: repository, dot: true })) {
    const action = parsed(await read(join(repository, path)));
    actions.set(`./${dirname(path).replaceAll('\\', '/')}`, actionRuns(action));
  }
  return actions;
}

function warning(path: string, shallow: ShallowGateJob): Finding {
  const { job, depth, dead } = shallow;
  const code = 'X_MANIFEST_BREAKING';
  const holds = depth === 1 ? 'one commit' : `${String(depth)} commits and not the base branch`;
  const why = dead
    ? ', and its step that fetches the base is under a matrix condition in a job with no matrix, so it never runs'
    : '';
  return {
    code,
    cause: `not judged: job ${singleLine(job)} of ${singleLine(path)} checks out ${holds}${why}, so contract-diff compares nothing there and a break of the published contract is green`,
    // The comment is YAML's too, so the whole line pastes.
    fix: `${fetchStep(shallow)}   # in ${quoteArg(singleLine(path))}, job ${quoteArg(singleLine(job))}, above the step that runs the gate`,
    docs: errorDocsUrl(code),
    at: path,
    // Nothing is red without the line, on this major: `x upgrade` keeps it apart from what is owed.
    meta: { advice: true },
  };
}

/** One warning per job, its path as a reader standing in the app opens it. */
export async function ciCheckoutWarnings(root: string): Promise<readonly Finding[]> {
  // The step runs only where the manifest is committed.
  if (!existsSync(join(root, MANIFEST_FILENAME))) return [];
  const repository = repositoryOf(root);
  const workflows = [
    ...new Bun.Glob('.github/workflows/*.{yml,yaml}').scanSync({ cwd: repository, dot: true }),
  ].sort();
  if (workflows.length === 0) return [];
  const manifest = PACKAGE.safeParse(parseJson(await read(join(root, 'package.json'))));
  const { scripts = {} } =
    manifest.issues === undefined
      ? (manifest.value as { readonly scripts?: Readonly<Record<string, string>> })
      : {};
  const actions = await localActions(repository);
  const sources = {
    scripts,
    app: posixRelative(repository, root) || '.',
    action: (uses: string) => actions.get(uses.replace(/\/$/, '')),
  };
  const found = await Promise.all(
    workflows.map(async (path) => {
      const shown = posixRelative(root, join(repository, path));
      const jobs = shallowGateJobs(parsed(await read(join(repository, path))), sources);
      return jobs.map((job) => warning(shown, job));
    }),
  );
  return found.flat();
}
