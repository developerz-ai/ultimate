// Close the flake issues `flake-hunt-verdict.ts` calls over: read each open one as it stands now, ask
// what became of its test, and close it with its last word. A refused call is a finding, and the other
// issues are still judged.

import { isFixShellSafe } from '../packages/core/src/error-render';
import { FLAKE_LEDGER } from './flake-hunt-file';
import { huntOf, pastHunts } from './flake-hunt-history';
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

const fileAndName = (title: string): readonly [string, string] | undefined => {
  const [, file = '', name = ''] = TEST_TITLE.exec(title) ?? [];
  const inTree = isFixShellSafe(file) && !file.startsWith('/') && !file.includes('..');
  return file !== '' && inTree ? [file, name] : undefined;
};

/** Said of a test whose file is not in the tree any more; undefined for every other one. */
async function goneFile(
  title: string,
  root: string,
  gh: Gh,
): Promise<string | Finding | undefined> {
  const [file] = fileAndName(title) ?? [];
  if (file === undefined || (await Bun.file(`${root}/${file}`).exists())) return undefined;
  // A test that runs tests prints files of its own, which were never in this tree.
  const path = ['--method', 'GET', 'repos/{owner}/{repo}/commits', '-f', `path=${file}`];
  const asked = await gh(['api', ...path, '-f', 'per_page=1', '--jq', 'length'], root);
  if (!asked.ok) return refusedCall(LEDGER, `ask for the commits of ${file}`, asked);
  return asked.output.trim() === '1'
    ? `The repository holds no \`${file}\` any more: its test was renamed or deleted.`
    : undefined;
}

/** Said of a test its file does not list, where its source does not hold the name either. */
async function unlistedTest(
  title: string,
  root: string,
  bun: BunTest | undefined,
): Promise<string | undefined> {
  const [file, name] = fileAndName(title) ?? [];
  if (file === undefined || name === undefined || NO_NAME.has(name)) return undefined;
  const source = Bun.file(`${root}/${file}`);
  const held = (await source.exists()) ? await registeredTests(file, root, bun) : undefined;
  if (held === undefined) return undefined;
  if (held.some((one) => ledgerTitle(`flake: ${file} > ${one}`) === title)) return undefined;
  // The round cut out a value its own process knew, and this one may not: no name to compare.
  if (name.includes('[redacted]')) return undefined;
  const leaf = (name.split(' > ').at(-1) ?? name).replace(/…$/, '');
  if ((await source.text()).includes(leaf)) return undefined;
  return `\`${file}\` lists no test of this name: it may have been renamed or deleted.`;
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
  const latest = huntOf(new Date(now).toISOString(), input.rounds);
  const hunts = input.rounds.length === 0 ? past.hunts : [...past.hunts, latest];
  const closed: string[] = [];
  const kept: string[] = [];
  const findings: Finding[] = [...past.findings];
  const read = async (number: number): Promise<IssueNow | Finding> => {
    const names = ['-F', 'owner={owner}', '-F', 'repo={repo}', '-F', `number=${number}`];
    const answer = await gh(['api', 'graphql', ...names, '-f', `query=${ISSUE}`], root);
    const issue = answer.ok ? issueIn(answer.output) : undefined;
    return issue ?? refusedCall(LEDGER, `read #${number}`, answer);
  };
  for (const { number, title } of open as { number: number; title: string }[]) {
    const file = await goneFile(title, root, gh);
    if (typeof file === 'object') findings.push(file);
    const gone = typeof file === 'string' ? file : undefined;
    let issue = await read(number);
    let verdict = 'code' in issue ? issue : verdictOn(issue, title, hunts, { gone });
    if ('close' in verdict && gone === undefined) {
      // Loading the file takes seconds: the issue is read again after it, right before it is closed.
      const unlisted = await unlistedTest(title, root, input.bun);
      issue = await read(number);
      verdict = 'code' in issue ? issue : verdictOn(issue, title, hunts, { unlisted });
    }
    if ('code' in verdict) {
      findings.push(verdict);
    } else if ('keep' in verdict) {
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
