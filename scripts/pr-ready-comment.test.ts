// `scripts/pr-ready-comment.ts`: an ordinary comment is no check, no review and no thread, so
// nothing counted it. The failure first: a request to hold merges stood as a comment on three pull
// requests, and all three were merged past it.

import { describe, expect, test } from 'bun:test';
import { fixProblem } from '../packages/cli/src/error-contract';
import type { RunResult } from './lib/run';
import type { Gh } from './pr-ready';
import { prReady } from './pr-ready';
import { commentFindings, newestByPerson, readTheComment } from './pr-ready-comment';

const HOLD = 'Please hold the merge until the release is in.';
const node = (id: number, over: Record<string, unknown> = {}) => ({
  url: `https://github.com/acme/app/pull/7#issuecomment-${String(id)}`,
  createdAt: '2026-12-25T12:31:41Z',
  authorAssociation: 'MEMBER',
  author: { login: 'ana', __typename: 'User' },
  body: HOLD,
  ...over,
});
const bot = (id: number) => node(id, { author: { login: 'review-bot', __typename: 'Bot' } });
const refuse = (cause: string) => new Error(cause);
const newest = (...nodes: readonly unknown[]) => newestByPerson(nodes, refuse);
const options = { withoutReview: false };

describe('the newest comment by a person', () => {
  test('a bot after it changes nothing, and bots alone are nobody', () => {
    expect(newest(node(1), node(2), bot(3))?.id).toBe('2');
    expect(newest(bot(1), bot(2))).toBeUndefined();
    expect(newest()).toBeUndefined();
  });

  test('an account deleted since wrote one too: only a bot is known to be none', () => {
    expect(newest(node(4, { author: null }))).toMatchObject({ id: '4', login: 'ghost' });
  });

  test('a comment that names no id is refused: no --read could name it', () => {
    expect(() => newest(node(1, { url: 'https://github.com/acme/app/pull/7' }))).toThrow('no id');
  });
});

describe('the finding', () => {
  const finding = (read?: string, over: Record<string, unknown> = {}) =>
    commentFindings('7', newest(node(41), node(42, over)), { ...options, read })[0];

  test('it prints the comment, who wrote it and when, and the line to run', () => {
    const one = finding();
    expect(one?.code).toBe('X_PR_COMMENT_UNREAD');
    expect(one?.cause).toContain(`comment 42 by ana (member), 2026-12-25T12:31:41Z: "${HOLD}"`);
    expect(one?.cause).toContain('a request to hold the merge');
    expect(one?.cause).toContain('your own account counts');
    expect(one?.fix).toStartWith('bun run scripts/pr-ready.ts 7 --read 42 ');
    expect(fixProblem(one?.fix ?? '')).toBeUndefined();
  });

  test('those before it are counted, for naming the newest says that they are read too', () => {
    expect(finding()?.cause).toEndWith('People wrote 1 before it: gh pr view 7 --comments');
    const [only] = commentFindings('7', newest(bot(1), node(42)), options);
    expect(only?.cause).toEndWith(`"${HOLD}"`);
  });

  test('naming it settles it; a later one asks again, and says the old name is not it', () => {
    expect(finding('42')).toBeUndefined();
    expect(finding('41')?.cause).toContain('--read 41 is another comment');
    expect(commentFindings('7', undefined, { ...options, read: '41' })).toEqual([]);
  });

  test('the line to run keeps a waived review waived', () => {
    const [one] = commentFindings('7', newest(node(42)), { withoutReview: true });
    expect(one?.fix).toStartWith('bun run scripts/pr-ready.ts 7 --without-review --read 42 ');
  });

  test('the text is one quoted line: no control or invisible character, a long one cut', () => {
    const cause = finding(undefined, {
      body: `a\r\n\u001b[2Jb\u200b\u202e "c"\n${'d'.repeat(2_000)}`,
    })?.cause;
    expect(cause).toContain('"a [2Jb \\"c\\" ddd');
    expect(cause).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(cause).toContain('more characters: https://github.com/acme/app/pull/7#issuecomment-42');
    expect(cause?.length).toBeLessThan(1_800);
  });
});

describe('--read', () => {
  test('takes the digits of one comment, and nothing else', () => {
    expect(readTheComment(undefined)).toBeUndefined();
    expect(readTheComment('42')).toBe('42');
    for (const wrong of [true, '', 'latest', '42,43', '#42'])
      expect(() => readTheComment(wrong)).toThrow(
        expect.objectContaining({ code: 'X_CLI_BAD_FLAG' }),
      );
  });
});

describe('asked of gh', () => {
  const ok = (value: unknown): RunResult => ({
    command: [],
    code: 0,
    ok: true,
    output: `${JSON.stringify(value)}\n`,
    durationMs: 1,
    timedOut: false,
  });
  const page = (comments: unknown) => ({
    data: { repository: { pullRequest: { comments } } },
  });
  const pull = (comments: unknown) => ({
    data: {
      repository: {
        pullRequest: {
          number: 7,
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          headRefOid: 'aaaaaaaa1111',
          baseRefName: 'main',
          reviews: { nodes: [] },
          reviewThreads: { totalCount: 0, nodes: [] },
          comments,
        },
      },
    },
  });
  const unread = async (gh: Gh, read?: string) =>
    (await prReady(7, { withoutReview: true, read }, gh)).findings.filter(
      (finding) => finding.code === 'X_PR_COMMENT_UNREAD',
    );

  test('a hundred bot comments after it do not hide it: the pages are read back', async () => {
    const befores: string[] = [];
    const gh: Gh = async (words) => {
      if (words[0] === 'repo') return ok({ nameWithOwner: 'acme/app' });
      if (words[1]?.includes('/rules/branches/')) return ok([]);
      const before = words.find((word) => word.startsWith('before='));
      if (before === undefined) {
        const nodes = Array.from({ length: 100 }, (_, at) => bot(1_000 + at));
        return ok(pull({ pageInfo: { hasPreviousPage: true, startCursor: 'c1' }, nodes }));
      }
      befores.push(before);
      return ok(page({ pageInfo: { hasPreviousPage: false }, nodes: [node(41), node(42)] }));
    };
    expect(await unread(gh)).toHaveLength(1);
    expect(await unread(gh, '42')).toEqual([]);
    expect(befores).toEqual(['before=c1', 'before=c1']);
  });

  test('an answer without its comments is refused, never read as none', async () => {
    const gh: Gh = async (words) => {
      if (words[0] === 'repo') return ok({ nameWithOwner: 'acme/app' });
      return ok(words[1]?.includes('/rules/branches/') ? [] : pull(undefined));
    };
    await expect(unread(gh)).rejects.toThrow(
      expect.objectContaining({
        code: 'X_PR_READ_FAILED',
        cause: expect.stringContaining('no comments'),
      }),
    );
  });
});
