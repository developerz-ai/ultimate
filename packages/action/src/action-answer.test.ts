// The flash's two halves: what the writer sends fits a cookie, and the reader trusts nothing the
// browser hands back, answers once, and only for the action it was asked about.

import { describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor, withChildContext } from '@ultimat3/core';
import { asCtx, defineHttpConfig, requestContext } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { action } from './action';
import type { ActionAnswer } from './action-answer';
import {
  ACTION_ANSWER_BUDGET,
  ACTION_ANSWER_COOKIE,
  answerIssues,
  fitAnswer,
  parseActionAnswer,
  useActionAnswer,
  useSubmissionId,
  withSubmission,
  writeActionAnswer,
} from './action-answer';

const config = defineHttpConfig({ rateLimit: { scope: 'process' } });

const named = (name: string) =>
  action({
    input: t.object({}),
    output: t.object({}),
    policy: allow(),
    handle: () => ({}),
  }).named(name);

const refusal: ActionAnswer = {
  action: 'createPost',
  outcome: 'refusal',
  code: 'X_INPUT_INVALID',
  issues: [{ path: 'title', rule: 'string.min', params: { min: 3 } }],
  truncated: false,
};

const ID = 'AAAAAAAAAAAA';
const OTHER = 'BBBBBBBBBBBB';

/** A page request after a submission: its URL names `id`, and the jar holds each `cookies` entry. */
const after = (cookies: Readonly<Record<string, string>>, id: string | null = ID) =>
  requestContext({
    url: new URL(`https://example.com/posts/new${id === null ? '' : `?x_answer=${id}`}`),
    method: 'get',
    role: 'web',
    config,
    requestHeaders: {
      cookie: Object.entries(cookies)
        .map(([key, value]) => `${ACTION_ANSWER_COOKIE}_${key}=${encodeURIComponent(value)}`)
        .join('; '),
    },
  });
const withCookie = (value: string) => after({ [ID]: value });

describe('parseActionAnswer', () => {
  test('round-trips what the writer sends', () => {
    expect(parseActionAnswer(JSON.stringify(refusal))).toEqual(refusal);
  });

  test.each([
    ['not JSON', '{'],
    ['no action', JSON.stringify({ outcome: 'success' })],
    ['an unknown outcome', JSON.stringify({ action: 'a', outcome: 'maybe' })],
    ['a code that is not one', JSON.stringify({ action: 'a', outcome: 'refusal', code: '<b>' })],
    ['nothing at all', null],
  ])('%s reads as null', (_label, raw) => {
    expect(parseActionAnswer(raw)).toBeNull();
  });
});

describe('answerIssues', () => {
  test('keeps the path, the rule and its numbers — never the value or the prose', () => {
    const issues = answerIssues([
      {
        path: 'card',
        message: 'too short',
        received: '4242',
        rule: 'string.min',
        params: { min: 16 },
      },
      { message: 'no path' },
    ]);
    expect(issues).toEqual([{ path: 'card', rule: 'string.min', params: { min: 16 } }]);
  });
});

describe('fitAnswer', () => {
  test('drops whole issues to stay under a cookie, and says so', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ path: `field${i}`, rule: 'required' }));
    const fitted = fitAnswer({ ...refusal, issues: many });
    expect(fitted.outcome === 'refusal' && fitted.truncated).toBe(true);
    expect(encodeURIComponent(JSON.stringify(fitted)).length).toBeLessThanOrEqual(1024);
  });
});

describe('withSubmission', () => {
  test("keeps every other byte of the target: a signed query's escapes are not rewritten", () => {
    expect(withSubmission('/download?file=a%20b&sig=x+y#top', ID)).toBe(
      `/download?file=a%20b&sig=x+y&x_answer=${ID}#top`,
    );
    expect(withSubmission('/posts', ID)).toBe(`/posts?x_answer=${ID}`);
    expect(withSubmission('/download?file=a&&sig=s', ID)).toBe(
      `/download?file=a&&sig=s&x_answer=${ID}`,
    );
  });

  test('replaces an id already on the target, however its name is escaped', () => {
    expect(withSubmission(`/posts?x_answer=${OTHER}&a=1&x%5Fanswer=z`, ID)).toBe(
      `/posts?a=1&x_answer=${ID}`,
    );
  });

  test('a target off this site gets no id', () => {
    for (const to of ['https://client.example/cb', '//evil.example', '/\\evil.example']) {
      expect(withSubmission(to, ID)).toBeUndefined();
    }
  });
});

describe('writeActionAnswer', () => {
  const big: ActionAnswer = fitAnswer({
    ...refusal,
    issues: Array.from({ length: 200 }, (_, i) => ({ path: `field${i}`, rule: 'required' })),
  });
  const THIRD = 'CCCCCCCCCCCC';
  const written = (ctx: ReturnType<typeof after>) => ctx.headers.getSetCookie().join('\n');

  test('unread flashes of other submissions are kept while all of them fit the budget', () => {
    const ctx = after({ [OTHER]: JSON.stringify(refusal) });
    runWithContext(asCtx(ctx), () => writeActionAnswer(refusal, ID));
    expect(written(ctx)).not.toContain(`${ACTION_ANSWER_COOKIE}_${OTHER}=`);
    expect(written(ctx)).toContain(`${ACTION_ANSWER_COOKIE}_${ID}=`);
  });

  test('past the budget the oldest unread flashes are cleared, so the header stays bounded', () => {
    // Oldest first, as a browser lists them: four full flashes and a small one, then a fifth full.
    const older = ['DDDDDDDDDDDD', 'EEEEEEEEEEEE', OTHER, 'FFFFFFFFFFFF'];
    const jar = Object.fromEntries([
      ...older.map((id) => [id, JSON.stringify(big)]),
      [THIRD, JSON.stringify(refusal)],
    ]);
    const ctx = after(jar);
    runWithContext(asCtx(ctx), () => writeActionAnswer(big, ID));
    const cleared = ctx.headers
      .getSetCookie()
      .filter((line) => line.includes('Max-Age=0'))
      .map((line) => line.split('=')[0]);
    expect(cleared).toEqual(older.slice(0, 2).map((id) => `${ACTION_ANSWER_COOKIE}_${id}`));
    const pair = (id: string, answer: ActionAnswer) =>
      `${ACTION_ANSWER_COOKIE}_${id}=${encodeURIComponent(JSON.stringify(answer))}`.length;
    const left = [
      ...older.slice(2).map((id) => pair(id, big)),
      pair(THIRD, refusal),
      pair(ID, big),
    ];
    expect(left.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(ACTION_ANSWER_BUDGET);
  });
});

describe('useActionAnswer', () => {
  test('answers the flash once and clears it', () => {
    const ctx = withCookie(JSON.stringify(refusal));
    expect(runWithContext(asCtx(ctx), () => useActionAnswer())).toEqual(refusal);
    expect(ctx.headers.getSetCookie().join('\n')).toContain(`${ACTION_ANSWER_COOKIE}_${ID}=;`);
  });

  test("given an action, another action's answer is not this form's", () => {
    const ctx = withCookie(JSON.stringify(refusal));
    expect(runWithContext(asCtx(ctx), () => useActionAnswer(named('deletePost')))).toBeNull();
    expect(ctx.headers.getSetCookie()).toEqual([]);
    expect(runWithContext(asCtx(ctx), () => useActionAnswer(named('createPost')))).toEqual(refusal);
  });

  test('given a name, the same filter: a page that may not import the action names it', () => {
    const ctx = withCookie(JSON.stringify(refusal));
    expect(runWithContext(asCtx(ctx), () => useActionAnswer('deletePost'))).toBeNull();
    expect(ctx.headers.getSetCookie()).toEqual([]);
    expect(runWithContext(asCtx(ctx), () => useActionAnswer('createPost'))).toEqual(refusal);
  });

  test('two submissions before either reloads: each page reads its own answer', () => {
    const second: ActionAnswer = { action: 'createPost', outcome: 'success' };
    const jar = { [ID]: JSON.stringify(refusal), [OTHER]: JSON.stringify(second) };
    expect(runWithContext(asCtx(after(jar, OTHER)), () => useActionAnswer())).toEqual(second);
    expect(runWithContext(asCtx(after(jar, ID)), () => useActionAnswer())).toEqual(refusal);
  });

  test('a read clears only its own submission, so the other tab still has its answer', () => {
    const jar = { [ID]: JSON.stringify(refusal), [OTHER]: JSON.stringify(refusal) };
    const ctx = after(jar, ID);
    runWithContext(asCtx(ctx), () => useActionAnswer());
    const cleared = ctx.headers.getSetCookie().join('\n');
    expect(cleared).toContain(`${ACTION_ANSWER_COOKIE}_${ID}=;`);
    expect(cleared).not.toContain(OTHER);
  });

  test('a URL with no submission id, or one that is not an id, reads nothing', () => {
    const jar = { [ID]: JSON.stringify(refusal) };
    expect(runWithContext(asCtx(after(jar, null)), () => useActionAnswer())).toBeNull();
    const short = { short: JSON.stringify(refusal) };
    expect(runWithContext(asCtx(after(short, 'short')), () => useActionAnswer())).toBeNull();
    expect(runWithContext(asCtx(after(jar, OTHER)), () => useActionAnswer())).toBeNull();
  });

  test('outside a request there is no answer: null, not X_NO_REQUEST', () => {
    const job = ctxOf({ role: 'web', locale: 'en' });
    expect(runWithContext(job, () => useActionAnswer())).toBeNull();
    expect(runWithContext(job, () => useActionAnswer('createPost'))).toBeNull();
  });

  test('with no context at all there is no request either: null', () => {
    expect(useActionAnswer()).toBeNull();
  });

  test('a child of a request is still the request: it refuses, and the flash is kept', () => {
    const ctx = withCookie(JSON.stringify(refusal));
    const read = () =>
      runWithContext(asCtx(ctx), () =>
        withChildContext({ actor: userActor({ id: 'u1' }) }, () => useActionAnswer('createPost')),
      );
    expect(read).toThrow(expect.objectContaining({ code: 'X_NO_REQUEST' }));
    expect(ctx.headers.getSetCookie()).toEqual([]);
  });
});

describe('useSubmissionId', () => {
  test('is the id the page URL names, read by the page that follows the submission', () => {
    expect(runWithContext(asCtx(after({}, ID)), () => useSubmissionId())).toBe(ID);
  });

  test('is the same id useActionAnswer clears the cookie of', () => {
    const ctx = after({ [ID]: JSON.stringify(refusal) }, ID);
    runWithContext(asCtx(ctx), () => useActionAnswer());
    expect(ctx.headers.getSetCookie().join('\n')).toContain(`${ACTION_ANSWER_COOKIE}_${ID}=;`);
    // On the SAME request, right after the flash was consumed: the id is the URL's, not the cookie's.
    expect(runWithContext(asCtx(ctx), () => useSubmissionId())).toBe(ID);
  });

  test('inside a scope derived from the request it is X_NO_REQUEST, as useActionAnswer is', () => {
    const read = () =>
      runWithContext(asCtx(after({}, ID)), () =>
        withChildContext({ actor: userActor({ id: 'u1' }) }, () => useSubmissionId()),
      );
    expect(read).toThrow(expect.objectContaining({ code: 'X_NO_REQUEST' }));
  });

  test('is null for a URL with no id, one that is not an id, and outside a request', () => {
    expect(runWithContext(asCtx(after({}, null)), () => useSubmissionId())).toBeNull();
    expect(runWithContext(asCtx(after({}, 'short')), () => useSubmissionId())).toBeNull();
    expect(
      runWithContext(ctxOf({ role: 'web', locale: 'en' }), () => useSubmissionId()),
    ).toBeNull();
    expect(useSubmissionId()).toBeNull();
  });

  test('reads the id without clearing anything: a page may ask more than once', () => {
    const ctx = after({ [ID]: JSON.stringify(refusal) }, ID);
    runWithContext(asCtx(ctx), () => {
      expect(useSubmissionId()).toBe(ID);
      expect(useSubmissionId()).toBe(ID);
    });
    expect(ctx.headers.getSetCookie()).toEqual([]);
  });
});
