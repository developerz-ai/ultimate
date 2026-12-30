// Close the flake issues `flake-hunt-verdict.ts` calls over: read each open one as it stands now, ask
// whether its test is still in the tree, and close it with its last word. A refused call is a finding,
// and the other issues are still judged.

import { isFixShellSafe } from '../packages/core/src/error-render';
import { FLAKE_LEDGER } from './flake-hunt-file';
import { pastHunts } from './flake-hunt-history';
import type { BunTest } from './flake-hunt-registered';
import { registeredTests } from './flake-hunt-registered';
import type { RoundDoc } from './flake-hunt-round';
import type { IssueNow } from './flake-hunt-verdict';
import { verdictOn } from './flake-hunt-verdict';
import { jsonDocument } from './lib/health-narrow';
import type { Gh, Ledger } from './lib/issue-ledger';
import { closeIssue, ledgerTitle, refusedCall } from './lib/issue-ledger';
import type { Finding } from './lib/log';
import { gh as ghRun } from './lib/release-due-gh';

const LEDGER: Ledger = {
  ...FLAKE_LEDGER,
  fix: 'gh auth status && bun run scripts/flake-hunt.ts close --dry-run --json',
  at: 'scripts/flake-hunt-close.ts',
};

const COMMENTS = 100;
const ISSUE = `query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){issue(number:$number){state createdAt body author{login __typename} editor{login __typename} labels(first:50){nodes{name}} comments(first:${COMMENTS}){totalCount nodes{createdAt body author{login __typename} editor{login __typename}}}}}}`;

/** A title the hunt wrote for a test: its file and its name. One for a whole suite names no file. */
const TEST_TITLE = /^flake: (\S+\.test\.[cm]?[jt]sx?) > (.+)$/s;
/** What Bun prints for a failure outside of any test: there is no name to look for. */
const NO_NAME = new Set(['(unnamed)', '(unhandled error)']);

/** Asks, once a file, whether an issue's test is still in the tree. */
export function whereabouts(root: string, gh: Gh, bun?: BunTest) {
  const names = new Map<string, readonly string[] | undefined>();
  return async (title: string): Promise<string | Finding | undefined> => {
    const [, file = '', name = ''] = TEST_TITLE.exec(title) ?? [];
    if (file === '' || !isFixShellSafe(file) || file.startsWith('/') || file.includes('..')) {
      return undefined;
    }
    const source = Bun.file(`${root}/${file}`);
    if (!(await source.exists())) {
      // A test that runs tests prints files of its own, which were never in this tree.
      const path = ['--method', 'GET', 'repos/{owner}/{repo}/commits', '-f', `path=${file}`];
      const asked = await gh(['api', ...path, '-f', 'per_page=1', '--jq', 'length'], root);
      if (!asked.ok) return refusedCall(LEDGER, `ask for the commits of ${file}`, asked);
      return asked.output.trim() === '1'
        ? `The repository holds no \`${file}\` any more: its test was renamed or deleted.`
        : undefined;
    }
    if (NO_NAME.has(name)) return undefined;
    if (!names.has(file)) names.set(file, await registeredTests(file, root, bun));
    const held = names.get(file);
    if (held === undefined) return undefined;
    if (held.some((one) => ledgerTitle(`flake: ${file} > ${one}`) === title)) return undefined;
    // The round cut out a value its own process knew, and this one may not: no name to compare.
    if (name.includes('[redacted]')) return undefined;
    // A file may register a test only where a service is up, and none is here: its source names it.
    const leaf = (name.split(' > ').at(-1) ?? name).replace(/…$/, '');
    if ((await source.text()).includes(leaf)) return undefined;
    return `\`${file}\` holds no test of this name any more: it was renamed or deleted.`;
  };
}

export interface Closing {
  readonly closed: readonly string[];
  /** Every issue left open, and why. */
  readonly kept: readonly string[];
  readonly findings: readonly Finding[];
}

const issueIn = (output: string): IssueNow | undefined => {
  const doc = jsonDocument(output) as
    | { data?: { repository?: { issue?: IssueNow | null } } }
    | undefined;
  return doc?.data?.repository?.issue ?? undefined;
};

/**
 * Judge every open flake issue, and close those that call for it: never with `dryRun`. `rounds` are
 * the hunt's own, just run and not yet downloadable. Each issue is read right before it is closed, so
 * what a person wrote meanwhile keeps it open.
 */
export async function closeQuiet(input: {
  readonly root: string;
  readonly rounds: readonly RoundDoc[];
  readonly dryRun: boolean;
  readonly gh?: Gh;
  readonly bun?: BunTest;
  readonly now?: number;
}): Promise<Closing> {
  const { root, gh = ghRun, now = Date.now() } = input;
  const list = ['issue', 'list', '--label', LEDGER.label, '--state', 'open', '--limit', '1000'];
  const listed = await gh([...list, '--json', 'number,title'], root);
  const open = listed.ok ? jsonDocument(listed.output) : undefined;
  if (!Array.isArray(open)) {
    const refused = refusedCall(LEDGER, `list the open ${LEDGER.label} issues`, listed);
    return { closed: [], kept: [], findings: [refused] };
  }
  if (open.length === 0) return { closed: [], kept: [], findings: [] };
  const past = await pastHunts(root, LEDGER, gh, now);
  const latest = { at: new Date(now).toISOString(), rounds: input.rounds };
  const hunts = input.rounds.length === 0 ? past.hunts : [...past.hunts, latest];
  const closed: string[] = [];
  const kept: string[] = [];
  const findings: Finding[] = [...past.findings];
  const whereIs = whereabouts(root, gh, input.bun);
  for (const { number, title } of open as { number: number; title: string }[]) {
    const gone = await whereIs(title);
    if (typeof gone === 'object') findings.push(gone);
    const names = ['-F', 'owner={owner}', '-F', 'repo={repo}', '-F', `number=${number}`];
    const read = await gh(['api', 'graphql', ...names, '-f', `query=${ISSUE}`], root);
    const issue = read.ok ? issueIn(read.output) : undefined;
    if (issue === undefined) {
      findings.push(refusedCall(LEDGER, `read #${number}`, read));
      continue;
    }
    const verdict = verdictOn(issue, title, hunts, typeof gone === 'string' ? gone : undefined);
    if ('keep' in verdict) {
      kept.push(`#${number} ${verdict.keep}: ${title}`);
    } else if (input.dryRun) {
      closed.push(`would close #${number}: ${title}\n    ${verdict.close}`);
    } else {
      const done = await closeIssue({ number, title }, verdict.close, root, LEDGER, gh);
      closed.push(...done.filed);
      findings.push(...done.findings);
    }
  }
  return { closed, kept, findings };
}
