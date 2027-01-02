// The open `flake-hunt` issues over `gh`: listed, read whole, and answered only while they still say
// what was read. The seeds of all of them take up to half an hour to replay, and a word a person
// writes meanwhile is one no replay knows of. GitHub closes on no condition, so each is read again
// right before its answer, and what is written within that second is missed.

import type { Answer } from './flake-hunt-close';
import { LABEL } from './flake-hunt-file';
import { jsonDocument } from './lib/health-narrow';
import type { Filed, Gh } from './lib/issue-ledger';
import type { Finding } from './lib/log';
import type { RunResult } from './lib/run';
import { ScriptError } from './lib/script-error';

export interface OpenIssue {
  readonly number: number;
  readonly title: string;
}

export interface ReadIssue {
  /** Open and under the label still: one that is neither is no hunt's to answer. */
  readonly open: boolean;
  readonly title: string;
  readonly body: string;
  readonly comments: readonly { readonly author: string; readonly body: string }[];
  /** One value for its labels and every word on it: another value, and it changed. */
  readonly mark: string;
}

const refused = (what: string, result: RunResult): ScriptError =>
  new ScriptError({
    code: 'X_FLAKE_HUNT_FILE_FAILED',
    cause: `gh could not ${what}: ${result.output.replace(/\s+/g, ' ').trim().slice(0, 500) || `exit ${result.code}`}`,
    fix: 'gh auth status && bun run scripts/flake-hunt.ts replay <round.json…>',
  });

const rec = (value: unknown): Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const isLabelled = (labels: unknown): boolean =>
  Array.isArray(labels) && labels.some((label) => rec(label)['name'] === LABEL);
/** What `gh` says of a number that names no issue: this one was listed, so it was deleted since. */
const GONE = /Could not resolve to an issue/;

export async function openIssues(root: string, gh: Gh): Promise<readonly OpenIssue[]> {
  const fields = ['--limit', '1000', '--json', 'number,title'];
  const listed = await gh(['issue', 'list', '--label', LABEL, '--state', 'open', ...fields], root);
  const doc = listed.ok ? jsonDocument(listed.output) : undefined;
  if (!Array.isArray(doc)) throw refused(`list the open ${LABEL} issues`, listed);
  return (doc as unknown[])
    .map(rec)
    .flatMap(({ number, title }) =>
      typeof number === 'number' && typeof title === 'string' ? [{ number, title }] : [],
    );
}

/** One by one: a list gives no more than the first hundred comments of each. Undefined: deleted. */
export async function readIssue(
  number: number,
  root: string,
  gh: Gh,
): Promise<ReadIssue | undefined> {
  const fields = ['--json', 'title,state,labels,body,comments'];
  const viewed = await gh(['issue', 'view', String(number), ...fields], root);
  if (!viewed.ok && GONE.test(viewed.output)) return undefined;
  const doc = rec(viewed.ok ? jsonDocument(viewed.output) : undefined);
  const said = doc['comments'];
  if (!Array.isArray(said)) throw refused(`read issue #${number}`, viewed);
  const body = text(doc['body']);
  const comments = (said as unknown[])
    .map(rec)
    .map((one) => ({ author: text(rec(one['author'])['login']), body: text(one['body']) }));
  const whole = JSON.stringify([doc['labels'], body, comments]);
  const mark = new Bun.CryptoHasher('sha256').update(whole).digest('hex');
  const open = doc['state'] === 'OPEN' && isLabelled(doc['labels']);
  return { open, title: text(doc['title']), body, comments, mark };
}

const ANSWER_AGAIN =
  'gh auth status && bun run scripts/flake-hunt.ts file <round.json…> <replay.json>';

/** Each answer on its own issue, by number. One that changed is left to the next hunt, which reads it. */
export async function giveAnswers(
  answers: readonly Answer[],
  root: string,
  gh: Gh,
): Promise<Filed> {
  const filed: string[] = [];
  const findings: Finding[] = [];
  for (const { number, title, mark, close, body } of answers) {
    try {
      const now = await readIssue(number, root, gh);
      if (!now?.open || now.title !== title || now.mark !== mark) {
        filed.push(`left #${number} as it is, for it changed since this hunt read it: ${title}`);
        continue;
      }
      const how = close
        ? ['close', String(number), '--comment']
        : ['comment', String(number), '--body'];
      const told = await gh(['issue', ...how, body], root);
      if (!told.ok) throw refused(`answer issue #${number}`, told);
      filed.push(`${close ? 'closed' : 'commented'} #${number}: ${title}`);
    } catch (cause) {
      if (!(cause instanceof ScriptError)) throw cause;
      findings.push({ ...cause.toFinding(), fix: ANSWER_AGAIN });
    }
  }
  return { filed, findings };
}
