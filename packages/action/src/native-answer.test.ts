// `native:` over the real pipeline: a browser's form POST is answered 303 with a flash, a refusal
// lands back with its code readable by the next render, and a fetch of the same action is unchanged.

import { describe, expect, test } from 'bun:test';
import { defineError, userActor } from '@ultimat3/core';
import { ACTION_ANSWER_PARAM } from '@ultimat3/core/page';
import type { HttpConfig } from '@ultimat3/http';
import {
  defineHttpConfig,
  httpServer,
  setCookie,
  setRedirect,
  unauthenticated,
  useRequestHeader,
} from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { AnyAction } from './action';
import { action } from './action';
import { ACTION_ANSWER_COOKIE, parseActionAnswer } from './action-answer';
import { toRoute } from './http';
import { answersNatively } from './native-answer';

const oneProcess = (): HttpConfig => defineHttpConfig({ rateLimit: { scope: 'process' } });

const TakenError = defineError({
  code: 'X_TEST_NATIVE_TITLE_TAKEN',
  status: 409,
  title: 'action native-answer fixture: the title is taken',
  cause: 'a fixture',
  fix: 'nothing: a fixture',
});

const WrongPasswordError = defineError({
  code: 'X_TEST_NATIVE_WRONG_PASSWORD',
  status: 401,
  title: 'action native-answer fixture: the password is wrong',
  cause: 'a fixture',
  fix: 'nothing: a fixture',
});

/** The titles a `create` handler ran for: a refusal by the schema runs none. */
const handled: string[] = [];

const create = (native?: { refusal?: boolean }) =>
  action({
    input: t.object({ title: t.string.min(3) }),
    output: t.object({ id: t.string }),
    policy: allow(),
    ...(native === undefined
      ? {}
      : {
          native: {
            success: (post: { readonly id: string }) => `/posts/${post.id}`,
            ...(native.refusal === true ? { refusal: () => '/posts/new?again=1' } : {}),
          },
        }),
    handle: ({ input }) => {
      handled.push(input.title);
      if (input.title === 'taken') throw new TakenError();
      if (input.title === 'wrong') throw new WrongPasswordError();
      return { id: `p-${input.title}` };
    },
  }).named('createPost');

const FORM = {
  accept: 'text/html,application/xhtml+xml',
  'content-type': 'application/x-www-form-urlencoded',
  origin: 'http://dev.test',
  referer: 'http://dev.test/posts/new',
};

const post = (target: AnyAction, body: string, headers: Record<string, string>) =>
  httpServer({ routes: [toRoute(target)], config: oneProcess() }).fetch(
    new Request('http://dev.test/api/posts/create', { method: 'POST', headers, body }),
  );

/** Where the response sends the browser, without the submission id the redirect carries. */
function locationOf(response: Response): string | null {
  const to = response.headers.get('location');
  if (to === null || !to.startsWith('/')) return to;
  const url = new URL(to, 'http://dev.test');
  url.searchParams.delete(ACTION_ANSWER_PARAM);
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The submission id on the redirect, or `null` when the redirect carries none. */
const submissionOf = (response: Response): string | null =>
  new URL(response.headers.get('location') ?? '/', 'http://dev.test').searchParams.get(
    ACTION_ANSWER_PARAM,
  );

/** The flash the response set, read the way the next render reads it: its submission's cookie. */
function flashOf(response: Response) {
  const id = submissionOf(response);
  if (id === null) return null;
  const name = `${ACTION_ANSWER_COOKIE}_${id}`;
  const line = response.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  if (line === undefined) return null;
  const value = line.slice(name.length + 1).split(';')[0] ?? '';
  return parseActionAnswer(decodeURIComponent(value));
}

/** Every flash cookie the response set, whatever its id: read off `Set-Cookie`, not the redirect. */
const answerCookies = (response: Response): readonly string[] =>
  response.headers.getSetCookie().filter((c) => c.startsWith(`${ACTION_ANSWER_COOKIE}_`));

describe('native: a form POST', () => {
  test('succeeds with a 303 to success(output) and a success flash', async () => {
    const response = await post(create({}), 'title=hello', FORM);
    expect(response.status).toBe(303);
    expect(locationOf(response)).toBe('/posts/p-hello');
    expect(flashOf(response)).toEqual({ action: 'createPost', outcome: 'success' });
  });

  test('each submission has its own id on the redirect and its own cookie', async () => {
    const first = await post(create({}), 'title=taken', FORM);
    const second = await post(create({}), 'title=hello', FORM);
    const [one, two] = [submissionOf(first), submissionOf(second)];
    expect(one).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(two).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(one).not.toBe(two);
    expect(flashOf(first)).toMatchObject({ outcome: 'refusal', code: 'X_TEST_NATIVE_TITLE_TAKEN' });
    expect(flashOf(second)).toEqual({ action: 'createPost', outcome: 'success' });
  });

  test('a refusal by the input schema, which runs no handler, carries its submission id too', async () => {
    handled.length = 0;
    const response = await post(create({}), 'title=no', FORM);
    expect(handled).toEqual([]);
    expect(submissionOf(response)).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(flashOf(response)).toMatchObject({ code: 'X_INPUT_INVALID' });
  });

  test('a refusal lands on refusal() with its code and the field issues', async () => {
    const response = await post(create({ refusal: true }), 'title=no', FORM);
    expect(response.status).toBe(303);
    expect(locationOf(response)).toBe('/posts/new?again=1');
    const flash = flashOf(response);
    expect(flash).toMatchObject({
      action: 'createPost',
      outcome: 'refusal',
      code: 'X_INPUT_INVALID',
    });
    expect(flash?.outcome === 'refusal' ? flash.issues[0] : null).toMatchObject({
      rule: 'string.min',
      params: { min: 3 },
    });
  });

  test('a refusal with no refusal() goes back to the form page, a declared code included', async () => {
    const response = await post(create({}), 'title=taken', FORM);
    expect(response.status).toBe(303);
    expect(locationOf(response)).toBe('/posts/new');
    expect(flashOf(response)).toMatchObject({ code: 'X_TEST_NATIVE_TITLE_TAKEN', issues: [] });
  });

  test("a 401 the handler throws is the form's refusal: a sign-in's wrong password", async () => {
    const response = await post(create({}), 'title=wrong', FORM);
    expect(response.status).toBe(303);
    expect(flashOf(response)).toMatchObject({ code: 'X_TEST_NATIVE_WRONG_PASSWORD' });
  });

  test('X_UNAUTHENTICATED is never a refusal: no session keeps the sign-in path', async () => {
    const guarded = action({
      input: t.object({ title: t.string }),
      output: t.object({ id: t.string }),
      policy: allow(),
      native: { success: () => '/done' },
      handle: () => {
        throw unauthenticated('/api/posts/create');
      },
    }).named('createPost');
    const response = await post(guarded, 'title=hello', FORM);
    expect(response.status).toBe(401);
    expect(answerCookies(response)).toEqual([]);
  });

  test('a Referer on another host is never a place to send the browser', async () => {
    const response = await post(create({}), 'title=no', {
      ...FORM,
      referer: 'https://evil.test/x',
    });
    expect(response.status).not.toBe(303);
    expect(answerCookies(response)).toEqual([]);
  });
});

describe('native: never a 303 off this origin', () => {
  const landsOn = (to: string) =>
    action({
      input: t.object({ title: t.string.min(3) }),
      output: t.object({ to: t.string }),
      policy: allow(),
      native: { success: (out: { readonly to: string }) => out.to, refusal: () => to },
      handle: ({ input }) => ({ to: input.title }),
    }).named('createPost');

  for (const referer of [
    'http://dev.test//evil.example/x',
    'http://dev.test/\\evil.example',
    'http://dev.test/.//evil.example',
  ]) {
    test(`a same-host Referer whose path reads as a host is not followed: ${referer}`, async () => {
      const response = await post(create({}), 'title=no', { ...FORM, referer });
      expect(response.status).not.toBe(303);
      expect(answerCookies(response)).toEqual([]);
    });
  }

  for (const to of ['//evil.example/x', '/\\evil.example', '\\\\evil.example', ' //evil.example']) {
    test(`a scheme-less success target that leaves this origin lands on the form: ${to}`, async () => {
      const response = await post(landsOn('/x'), `title=${encodeURIComponent(to)}`, FORM);
      expect(response.status).toBe(303);
      expect(locationOf(response)).toBe('/posts/new');
    });

    test(`a scheme-less refusal target that leaves this origin is not followed: ${to}`, async () => {
      const response = await post(landsOn(to), 'title=no', FORM);
      expect(response.status).not.toBe(303);
    });
  }

  test('a same-origin target is its path; an absolute URL the app wrote is kept', async () => {
    const same = await post(
      landsOn('/x'),
      `title=${encodeURIComponent('http://dev.test/a?b=1')}`,
      FORM,
    );
    expect(locationOf(same)).toBe('/a?b=1');
    const away = 'https://client.example/callback?code=1';
    const oauth = await post(landsOn('/x'), `title=${encodeURIComponent(away)}`, FORM);
    // By a page: `form-action 'self'` stops the 303 itself (`@ultimat3/http`, form-leave.ts).
    expect(oauth.status).toBe(200);
    expect(await oauth.text()).toContain(`<a href="${away}">`);
    expect(submissionOf(oauth)).toBeNull();
    expect(answerCookies(oauth)).toEqual([]);
  });

  test('a script scheme is never a landing', async () => {
    const response = await post(
      landsOn('/x'),
      `title=${encodeURIComponent('javascript:alert(1)')}`,
      FORM,
    );
    expect(locationOf(response)).toBe('/posts/new');
  });
});

describe('native: the submission id reaches the handler and the refusal path', () => {
  /** An action whose handler and refusal() record the submission id they were handed. */
  const recording = (seen: { handler: (string | undefined)[]; refusal: (string | undefined)[] }) =>
    action({
      input: t.object({ title: t.string.min(3) }),
      output: t.object({ id: t.string }),
      policy: allow(),
      native: {
        success: () => '/done',
        refusal: (refusal) => {
          seen.refusal.push(refusal.submission);
          return '/posts/new';
        },
      },
      handle: ({ input, ctx }) => {
        seen.handler.push(ctx.submission?.id);
        if (input.title === 'taken') throw new TakenError();
        return { id: input.title };
      },
    }).named('createPost');

  test('a success: the handler sees the id the redirect and the cookie name carry', async () => {
    const seen = { handler: [] as (string | undefined)[], refusal: [] as (string | undefined)[] };
    const response = await post(recording(seen), 'title=hello', FORM);
    const id = submissionOf(response);
    expect(id).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(seen.handler).toEqual([id ?? undefined]);
    expect(
      response.headers.getSetCookie().some((c) => c.startsWith(`${ACTION_ANSWER_COOKIE}_${id}=`)),
    ).toBe(true);
  });

  test('a refusal by the handler: the handler and refusal() see that same id', async () => {
    const seen = { handler: [] as (string | undefined)[], refusal: [] as (string | undefined)[] };
    const response = await post(recording(seen), 'title=taken', FORM);
    const id = submissionOf(response);
    // A redirect that carries no id would let two callbacks that saw none agree: it carries one.
    expect(id).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(seen.handler).toEqual([id ?? undefined]);
    expect(seen.refusal).toEqual([id ?? undefined]);
  });

  test('a refusal by the input schema runs no handler, and refusal() still sees the id', async () => {
    const seen = { handler: [] as (string | undefined)[], refusal: [] as (string | undefined)[] };
    const response = await post(recording(seen), 'title=no', FORM);
    expect(seen.handler).toEqual([]);
    const id = submissionOf(response);
    expect(id).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(seen.refusal).toEqual([id ?? undefined]);
  });

  test('two submissions each see their own id', async () => {
    const seen = { handler: [] as (string | undefined)[], refusal: [] as (string | undefined)[] };
    const first = await post(recording(seen), 'title=one', FORM);
    const second = await post(recording(seen), 'title=two', FORM);
    expect(seen.handler).toEqual([
      submissionOf(first) ?? undefined,
      submissionOf(second) ?? undefined,
    ]);
    expect(seen.handler[0]).not.toBe(seen.handler[1]);
  });

  test('the handler keeps the request: setRedirect, setCookie and a header read still work beside ctx.submission', async () => {
    const seen = { id: undefined as string | undefined, referer: null as string | null };
    const target = action({
      input: t.object({ title: t.string.min(3) }),
      output: t.object({ id: t.string }),
      policy: allow(),
      native: { success: () => '/ignored' },
      handle: ({ input, ctx }) => {
        seen.id = ctx.submission?.id;
        seen.referer = useRequestHeader('referer');
        setCookie('seen', 'yes');
        // The sign-in's `next`: the one thing success(output) cannot see.
        setRedirect('/next?x=1');
        return { id: input.title };
      },
    }).named('createPost');
    const response = await post(target, 'title=hello', FORM);
    expect(response.status).toBe(303);
    expect(locationOf(response)).toBe('/next?x=1');
    expect(submissionOf(response)).toBe(seen.id ?? null);
    expect(seen.referer).toBe('http://dev.test/posts/new');
    expect(response.headers.getSetCookie().some((c) => c.startsWith('seen=yes'))).toBe(true);
  });

  test('a JSON call to the same action has no submission, nor does a direct call', async () => {
    // Whether the context HAS the key, not just what it reads: `submission: undefined` is a key.
    const keys: boolean[] = [];
    const target = action({
      input: t.object({ title: t.string.min(3) }),
      output: t.object({ id: t.string }),
      policy: allow(),
      native: { success: () => '/done' },
      handle: ({ input, ctx }) => {
        keys.push('submission' in ctx);
        return { id: input.title };
      },
    }).named('createPost');
    const json = await post(target, JSON.stringify({ title: 'hello' }), {
      'content-type': 'application/json',
    });
    expect(json.status).toBe(200);
    await target.as(userActor({ id: 'u1' }), { title: 'direct' });
    expect(keys).toEqual([false, false]);
    // The same action, answered natively, does have it: the check is not vacuous.
    await post(target, 'title=native', FORM);
    expect(keys).toEqual([false, false, true]);
  });
});

describe('native: every other caller is unchanged', () => {
  test('a fetch of JSON gets the output as JSON', async () => {
    const response = await post(create({ refusal: true }), JSON.stringify({ title: 'hello' }), {
      'content-type': 'application/json',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 'p-hello' });
    expect(answerCookies(response)).toEqual([]);
  });

  test('a JSON body is never a form, even from a caller that accepts html', async () => {
    const response = await post(create({ refusal: true }), JSON.stringify({ title: 'hello' }), {
      ...FORM,
      'content-type': 'application/json',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 'p-hello' });
  });

  test('a form body from a caller that does not ask for a page gets JSON', async () => {
    const response = await post(create({ refusal: true }), 'title=hello', {
      ...FORM,
      accept: 'application/json',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 'p-hello' });
    expect(answerCookies(response)).toEqual([]);
  });

  test('a fetch refusal is the problem document', async () => {
    const response = await post(create({ refusal: true }), JSON.stringify({ title: 'no' }), {
      'content-type': 'application/json',
    });
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('X_INPUT_INVALID');
  });

  test('an action with no native answers a form POST as it always did', async () => {
    const response = await post(create(), 'title=hello', FORM);
    expect(response.status).toBe(200);
    expect(answerCookies(response)).toEqual([]);
  });
});

describe('answersNatively', () => {
  test('is the declaration, read off the action', () => {
    expect(answersNatively(create({}))).toBe(true);
    expect(answersNatively(create())).toBe(false);
  });
});

// Without a script the browser throws the form away with the page it leaves: a refused sign-up came
// back with every box empty. The action names what the next page may put back, and nothing else is.
describe('what a refused form gets back', () => {
  const account = (echo?: readonly string[]) =>
    action({
      input: t.object({
        handle: t.string.min(3),
        email: t.string,
        bio: t.string.optional(),
        password: t.string.optional(),
        apiKey: t.string.optional(),
      }),
      output: t.object({ id: t.string }),
      policy: allow(),
      native: { success: () => '/done', ...(echo === undefined ? {} : { echo }) },
      handle: () => {
        throw new TakenError();
      },
    }).named('createPost');
  const answered = async (target: AnyAction, fields: Record<string, string>) => {
    const response = await post(target, new URLSearchParams(fields).toString(), FORM);
    const raw = decodeURIComponent(answerCookies(response)[0]?.split(/[=;]/)[1] ?? '');
    const flash = flashOf(response);
    const answer = flash?.outcome === 'refusal' ? flash : null;
    return { response, raw, answer };
  };
  const typed = { handle: 'ada', email: 'ada@demo.example', password: 'hunter2', apiKey: 'k-1' };

  test('the fields it names, whether a rule or the handler refused; never a credential', async () => {
    const target = account(['handle', 'email', 'password', 'apiKey', 'absent']);
    for (const handle of ['ada', 'x']) {
      const { raw, answer } = await answered(target, { ...typed, handle });
      expect(answer?.values).toEqual({
        handle,
        email: 'ada@demo.example',
      });
      expect(raw).not.toContain('hunter2');
      expect(raw).not.toContain('k-1');
    }
  });

  test('nothing unless it names them', async () => {
    const { raw, answer } = await answered(account(), typed);
    expect(answer).not.toBeNull();
    expect(answer?.values).toBeUndefined();
    expect(raw).not.toContain('ada@demo.example');
  });

  test('a text too long for the flash is left out whole, and the others still come back', async () => {
    const { raw, answer } = await answered(account(['bio', 'handle']), {
      ...typed,
      bio: 'é'.repeat(4000),
    });
    expect(answer?.values).toEqual({ handle: 'ada' });
    expect(encodeURIComponent(raw).length).toBeLessThanOrEqual(1024);
  });

  test('a cookie somebody wrote by hand gives text or nothing', () => {
    const forged = { action: 'a', outcome: 'refusal', code: 'X_A', issues: [], truncated: false };
    for (const values of [7, null, 'x', ['a'], { handle: 1 }]) {
      const answer = parseActionAnswer(JSON.stringify({ ...forged, values }));
      expect(answer?.outcome === 'refusal' && (answer.values ?? {})).toEqual({});
    }
  });

  test('the redirect says it was refused, for the router; a success says nothing', async () => {
    const { response } = await answered(account(), typed);
    expect(response.headers.get('x-ultimate-refused')).toBe('1');
    const taken = await post(create({}), 'title=hello', FORM);
    expect([taken.status, taken.headers.get('x-ultimate-refused')]).toEqual([303, null]);
  });
});
