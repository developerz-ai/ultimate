// Close the flake issues `flake-hunt-verdict.ts` calls over: read each open one as it stands now, and
// close it with its last word. Nothing of the checkout is asked, which may be at any commit. A refused
// call is a finding, and the other issues are still judged.

import { FLAKE_LEDGER } from './flake-hunt-file';
import { huntOf, pastHunts } from './flake-hunt-history';
import type { RoundDoc } from './flake-hunt-round';
import type { IssueNow } from './flake-hunt-verdict';
import { verdictOn } from './flake-hunt-verdict';
import { jsonDocument } from './lib/health-narrow';
import type { Gh, Ledger } from './lib/issue-ledger';
import { closeIssue, refusedCall } from './lib/issue-ledger';
import type { Finding } from './lib/log';
import { gh as ghRun } from './lib/release-due-gh';

const LEDGER: Ledger = {
  ...FLAKE_LEDGER,
  fix: 'gh auth status && bun run scripts/flake-hunt.ts close --dry-run --json',
  at: 'scripts/flake-hunt-close.ts',
};

const COMMENTS = 100;
const ISSUE = `query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){issue(number:$number){state createdAt author{login __typename} editor{login __typename} labels(first:50){nodes{name}} comments(first:${COMMENTS}){totalCount nodes{createdAt author{login __typename} editor{login __typename}}}}}}`;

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
    const issue = await read(number);
    const verdict = 'code' in issue ? issue : verdictOn(issue, title, hunts);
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
