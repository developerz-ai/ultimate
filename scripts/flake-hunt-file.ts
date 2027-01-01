// File a hunt's flakes: one issue per failing test, found again by its stable title, so a test that
// fails in every hunt collects comments on one issue instead of a pile of duplicates. A closed issue
// whose test failed again is reopened: a flake that recurs was not fixed. When one may be closed is
// `flake-hunt-close.ts`'s.

import { orderTable, SAW_FAIL } from './flake-hunt-close';
import { fileAloneCommand, type RoundDoc, UNREADABLE } from './flake-hunt-round';
import type { Filed, Gh, IssuePlan, Ledger } from './lib/issue-ledger';
import { fence, fileIssues as fileLedger, ledgerTitle } from './lib/issue-ledger';
import { issueExcerpt } from './lib/issue-text';
import { gh as ghRun } from './lib/release-due-gh';

export type { Gh, IssuePlan } from './lib/issue-ledger';

/** The one label every flake-hunt issue carries — what `gh issue list --label` finds them by. */
export const LABEL = 'flake-hunt';

const LEDGER: Ledger = {
  label: LABEL,
  color: 'fbca04',
  description: 'a test flake-hunt.yml saw fail under a shuffled order',
  code: 'X_FLAKE_HUNT_FILE_FAILED',
  fix: 'gh auth status && bun run scripts/flake-hunt.ts file <round.json…>',
  at: 'scripts/flake-hunt-file.ts',
};

const titleOf = (name: string): string => ledgerTitle(`flake: ${name}`);

/** The title a test's issue is filed and found again under. */
export const testTitle = (file: string, test: string): string => titleOf(`${file} > ${test}`);

/** The test of `file` that `title` names. Of a title cut short that is no test's whole name. */
export const testNamedBy = (title: string, file: string): string | undefined => {
  const before = `flake: ${file} > `;
  return title.startsWith(before) ? title.slice(before.length) : undefined;
};

const bodyOf = (
  hits: readonly { readonly round: RoundDoc; readonly file?: string; readonly excerpt: string }[],
  runUrl: string | undefined,
): string => {
  const [first] = hits;
  const lines = [
    `${SAW_FAIL}${runUrl === undefined ? '' : ` in ${runUrl}`}.`,
    '',
    orderTable(hits.map(({ round }) => round)),
    '',
    'Replay each round in its order:',
    fence('sh', [...new Set(hits.map(({ round }) => round.rerun))].join('\n')),
  ];
  if (first?.file !== undefined) {
    lines.push(
      '',
      'The file alone, same seed — order across files is lost, so green here is not a fix:',
      fence('sh', fileAloneCommand(first.round.suite, first.file, first.round.seed)),
    );
  }
  lines.push('', 'What the failure said:', fence('text', issueExcerpt(first?.excerpt ?? '')));
  return lines.join('\n');
};

/** The issues a night's rounds call for, one per failing test, in first-seen order. */
export function issuesFor(rounds: readonly RoundDoc[], runUrl: string | undefined): IssuePlan[] {
  type Hit = { readonly round: RoundDoc; readonly file?: string; readonly excerpt: string };
  const byTitle = new Map<string, Hit[]>();
  const add = (title: string, hit: Hit): void => {
    byTitle.set(title, [...(byTitle.get(title) ?? []), hit]);
  };
  for (const round of rounds) {
    for (const failure of round.failures) {
      add(testTitle(failure.file, failure.test), { round, ...failure });
    }
    // A round that broke off named the tests that had failed by then, and nobody knows of the rest.
    const brokeOff = round.findings.some(({ code }) => code === UNREADABLE);
    if (!round.ok && (round.failures.length === 0 || brokeOff)) {
      add(titleOf(`${round.suite} run red with no failing test named`), {
        round,
        excerpt: [...round.findings.map((one) => `${one.code}: ${one.cause}`), round.tail].join(
          '\n',
        ),
      });
    }
  }
  return [...byTitle].map(([title, hits]) => ({ title, body: bodyOf(hits, runUrl) }));
}

/** One issue per plan, found again by title: the shared ledger, under the flake-hunt label. */
export const fileIssues = (
  plans: readonly IssuePlan[],
  root: string,
  gh: Gh = ghRun,
  resolved: readonly IssuePlan[] = [],
  noted: readonly IssuePlan[] = [],
): Promise<Filed> => fileLedger(plans, root, LEDGER, gh, resolved, noted);
