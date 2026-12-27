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
import type { Fields, ShallowGateJob } from './ci-gate-jobs';
import { actionSteps, localUses, shallowGateJobs } from './ci-gate-jobs';
import type { Finding } from './output';
import { posixRelative } from './posix-path';
import { quoteArg } from './shell-quote';
import { parseJson } from './upgrade-registry';
import { BASE_FETCH } from './verify-contract-self';

const PACKAGE = t.object({ scripts: t.optional(t.record(t.string)) });

/**
 * `BASE_FETCH` where nothing keeps a credential: said to each command that asks the remote. The empty
 * one first: git asks its helpers in turn and takes the first answer, a revoked one too.
 */
const TOKEN_FETCH = BASE_FETCH.replace(
  /\bgit (?=fetch|remote)/g,
  "git -c credential.helper= -c credential.helper='!gh auth git-credential' ",
);

/**
 * The step to paste, in the folder of the checkout it is for. A private repository answers no fetch
 * without a token, and the one a checkout did not keep reaches this step alone: nothing is written
 * into the repository's config, where the steps behind it would find a helper without its token.
 */
function fetchStep({ folder, credential }: ShallowGateJob): string {
  if (folder === undefined && !credential) return `- run: ${BASE_FETCH}`;
  const at = folder === undefined ? '' : `working-directory: ${JSON.stringify(folder)}, `;
  return credential
    ? `- { ${at}env: { GH_TOKEN: "\${{ github.token }}" }, run: "${TOKEN_FETCH}" }`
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

/**
 * The steps of each local action the workflows call, by the `uses:` that names it: any folder of the
 * repository may hold one. Of its two spellings the runner takes `action.yml` first.
 */
async function localActions(
  repository: string,
  workflows: readonly unknown[],
): Promise<ReadonlyMap<string, readonly Fields[]>> {
  const actions = new Map<string, readonly Fields[]>();
  for (const uses of new Set(workflows.flatMap(localUses))) {
    const folder = join(repository, uses);
    // Out of the repository, which a folder that only begins with two dots is not.
    if (/^\.\.(?:\/|$)/.test(posixRelative(repository, folder))) continue;
    const file = ['action.yml', 'action.yaml']
      .map((name) => join(folder, name))
      .find((path) => existsSync(path));
    if (file !== undefined) actions.set(uses, actionSteps(parsed(await read(file))));
  }
  return actions;
}

function warning(path: string, shallow: ShallowGateJob): Finding {
  const { job, depth, longer, dead } = shallow;
  const code = 'X_MANIFEST_BREAKING';
  const commits = depth === 1 ? 'one commit' : `${String(depth)} commits`;
  const holds = depth === 1 || longer ? commits : `${commits} and not the base branch`;
  const unseen = longer
    ? `so contract-diff compares the last commit alone of a push of ${String(depth)} or more, where the manifest before it can be read, and a break in an earlier one is green`
    : 'so contract-diff compares nothing there and a break of the published contract is green';
  const why = dead
    ? ', and its step that fetches the base is under a matrix condition in a job with no matrix, so it never runs'
    : '';
  return {
    code,
    cause: `not judged${longer ? ' as a whole' : ''}: job ${singleLine(job)} of ${singleLine(path)} checks out ${holds}${why}, ${unseen}`,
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
  const paths = [
    ...new Bun.Glob('.github/workflows/*.{yml,yaml}').scanSync({ cwd: repository, dot: true }),
  ].sort();
  if (paths.length === 0) return [];
  const manifest = PACKAGE.safeParse(parseJson(await read(join(root, 'package.json'))));
  const { scripts = {} } =
    manifest.issues === undefined
      ? (manifest.value as { readonly scripts?: Readonly<Record<string, string>> })
      : {};
  const workflows = await Promise.all(
    paths.map(async (path) => ({ path, file: parsed(await read(join(repository, path))) })),
  );
  const actions = await localActions(
    repository,
    workflows.map(({ file }) => file),
  );
  const sources = {
    scripts,
    app: posixRelative(repository, root) || '.',
    action: (uses: string) => actions.get(uses),
  };
  return workflows.flatMap(({ path, file }) => {
    const shown = posixRelative(root, join(repository, path));
    return shallowGateJobs(file, sources).map((job) => warning(shown, job));
  });
}
