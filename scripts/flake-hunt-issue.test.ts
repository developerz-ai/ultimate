// `flake-hunt-issue.ts` over an injected `gh`: an answer goes to its issue by number, and only while
// that issue is open and says what it said when it was read.

import { describe, expect, test } from 'bun:test';
import type { Answer } from './flake-hunt-close';
import { giveAnswers, readIssue } from './flake-hunt-issue';
import type { RunResult } from './lib/run';

const TITLE = 'flake: packages/a.test.ts > a';
const asRead = {
  title: TITLE,
  state: 'OPEN',
  labels: [{ name: 'flake-hunt' }],
  body: '`flake-hunt` saw this fail.',
  comments: [{ author: { login: 'github-actions' }, body: '`flake-hunt` saw this pass.' }],
};

const answered = (output: string, ok = true): RunResult => ({
  command: [],
  code: ok ? 0 : 1,
  ok,
  output,
  durationMs: 1,
  timedOut: false,
});

/** `gh` over the issues it holds by number; what is written is kept, and `refuse` is a call it refuses. */
const ghOf = (issues: Readonly<Record<string, unknown>>, refuse?: string) => {
  const told: string[] = [];
  const gh = async (args: readonly string[]): Promise<RunResult> => {
    if (args[1] === 'view') {
      const issue = issues[args[2] ?? ''];
      return issue === undefined ? answered('HTTP 502', false) : answered(JSON.stringify(issue));
    }
    if (args[1] === refuse) return answered('HTTP 502', false);
    told.push(args.join(' '));
    return answered('');
  };
  return { gh, told };
};

const answerTo = async (number: number, close: boolean): Promise<Answer> => {
  const read = await readIssue(number, '.', ghOf({ [number]: asRead }).gh);
  return { number, title: TITLE, mark: read?.mark ?? '', close, body: 'B' };
};

describe('unit · flake-hunt · an answer on an open issue', () => {
  test('two issues of one title each get their own, by number', async () => {
    const { gh, told } = ghOf({ 7: asRead, 8: asRead });
    const answers = [await answerTo(7, true), await answerTo(8, false)];
    expect(await giveAnswers(answers, '.', gh)).toEqual({
      filed: [`closed #7: ${TITLE}`, `commented #8: ${TITLE}`],
      findings: [],
    });
    expect(told).toEqual(['issue close 7 --comment B', 'issue comment 8 --body B']);
  });

  const person = { author: { login: 'somebody' }, body: 'Still red.' };
  test.each([
    ['a new comment', { comments: [...asRead.comments, person] }],
    ['a comment edited', { comments: [{ ...asRead.comments[0], body: 'no' }] }],
    ['a comment taken away', { comments: [] }],
    ['its text', { body: 'Another.' }],
    ['its title', { title: 'flake: packages/a.test.ts > b' }],
    ['its label', { labels: [] }],
    ['closed by now', { state: 'CLOSED' }],
  ])('%s: it is left as it is, neither closed nor told', async (_, over) => {
    const { gh, told } = ghOf({ 7: { ...asRead, ...over } });
    for (const close of [true, false]) {
      const { filed, findings } = await giveAnswers([await answerTo(7, close)], '.', gh);
      expect(filed).toEqual([`left #7 as it is, for it changed since this hunt read it: ${TITLE}`]);
      expect(findings).toEqual([]);
    }
    expect(told).toEqual([]);
  });

  test('an issue gh does not show is not closed, and the next one is still answered', async () => {
    const { gh, told } = ghOf({ 8: asRead });
    const answers = [await answerTo(7, true), await answerTo(8, true)];
    const { findings } = await giveAnswers(answers, '.', gh);
    expect(told).toEqual(['issue close 8 --comment B']);
    expect(findings.map(({ code }) => code)).toEqual(['X_FLAKE_HUNT_FILE_FAILED']);
    expect(findings[0]?.cause).toBe('gh could not read issue #7: HTTP 502');
    expect(findings[0]?.fix).toContain('flake-hunt.ts file ');
  });

  test('an issue that was deleted is left alone, and is no finding', async () => {
    const gone = 'GraphQL: Could not resolve to an issue or pull request with the number of 7.';
    const gh = async (): Promise<RunResult> => answered(gone, false);
    expect(await readIssue(7, '.', gh)).toBeUndefined();
    expect(await giveAnswers([await answerTo(7, true)], '.', gh)).toEqual({
      filed: [`left #7 as it is, for it changed since this hunt read it: ${TITLE}`],
      findings: [],
    });
  });

  test('a refused close is a finding', async () => {
    const { gh } = ghOf({ 7: asRead }, 'close');
    const { filed, findings } = await giveAnswers([await answerTo(7, true)], '.', gh);
    expect(filed).toEqual([]);
    expect(findings[0]?.cause).toBe('gh could not answer issue #7: HTTP 502');
  });
});
