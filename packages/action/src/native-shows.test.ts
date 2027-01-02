// `native.shows` over the real pipeline: an outage the action names comes back to its form, and is a failure
// all the same for the monitor, the log and every caller that is no form.

import { expect, test } from 'bun:test';
import { defineError, isUltimateError } from '@ultimat3/core';
import { ACTION_ANSWER_PARAM } from '@ultimat3/core/page';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { action } from './action';
import { ACTION_ANSWER_COOKIE, parseActionAnswer } from './action-answer';
import { toRoute } from './http';

const fixture = { cause: 'a fixture', fix: 'nothing: a fixture' } as const;
const DownError = defineError({
  code: 'X_TEST_NATIVE_SHOWS_DOWN',
  status: 502,
  title: 'action native-shows fixture: the service behind it is down',
  ...fixture,
});
const FullError = defineError({
  code: 'X_TEST_NATIVE_SHOWS_FULL',
  status: 409,
  title: 'action native-shows fixture: no seat is left',
  ...fixture,
});

const connecting = (shows?: readonly string[], fails: new () => Error = DownError) =>
  action({
    input: t.object({ name: t.string }),
    output: t.object({ id: t.string }),
    policy: allow(),
    native: { success: () => '/done', ...(shows === undefined ? {} : { shows }) },
    handle: () => {
      throw new fails();
    },
  }).named('connectService');

/** One post of the form, or of a client that is none, and what the app's own sink heard of it. */
async function posted(target: ReturnType<typeof connecting>, form = true) {
  const heard: unknown[] = [];
  const route = toRoute(target);
  const response = await httpServer({
    routes: [route],
    config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
    hooks: { onError: (error) => void heard.push(isUltimateError(error) ? error.code : error) },
  }).fetch(
    new Request(`http://dev.test${route.path}`, {
      method: 'POST',
      headers: {
        accept: form ? 'text/html' : 'application/json',
        'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        origin: 'http://dev.test',
        referer: 'http://dev.test/services/new',
      },
      body: form ? 'name=Ada' : JSON.stringify({ name: 'Ada' }),
    }),
  );
  const to = new URL(response.headers.get('location') ?? '/', 'http://dev.test');
  const name = `${ACTION_ANSWER_COOKIE}_${to.searchParams.get(ACTION_ANSWER_PARAM)}=`;
  const line = response.headers.getSetCookie().find((cookie) => cookie.startsWith(name));
  const flash = line?.slice(name.length).split(';')[0];
  return {
    status: response.status,
    page: to.pathname,
    answer: flash === undefined ? null : parseActionAnswer(decodeURIComponent(flash)),
    heard,
  };
}

test('an outage the action names lands on its form with the code, and is reported as a failure', async () => {
  const shown = await posted(connecting([DownError.code]));
  expect(shown).toMatchObject({ status: 303, page: '/services/new' });
  expect(shown.answer).toMatchObject({ outcome: 'refusal', code: DownError.code });
  expect(shown.heard).toEqual([DownError.code]);
});

test('no other caller hears anything else, and an outage nobody named keeps the error page', async () => {
  expect(await posted(connecting([DownError.code]), false)).toMatchObject({
    status: 502,
    answer: null,
    heard: [DownError.code],
  });
  expect(await posted(connecting())).toMatchObject({ status: 502, answer: null });
  // A refusal is shown as ever, and is no failure: nobody is told.
  expect(await posted(connecting([DownError.code], FullError))).toMatchObject({
    status: 303,
    answer: { code: FullError.code },
    heard: [],
  });
});

test.each([
  ['a refusal, which a form shows anyway', [FullError.code], 'answers 409'],
  ['a code nobody declared', ['X_TEST_NATIVE_SHOWS_NEVER'], 'no registered HTTP status'],
  ['one code twice', [DownError.code, DownError.code], 'listed twice'],
  ['no list', DownError.code as unknown as readonly string[], 'not an array'],
])('%s is refused where the action is declared', (_, shows, why) => {
  let refused: unknown;
  try {
    connecting(shows);
  } catch (error) {
    refused = error;
  }
  if (!isUltimateError(refused)) return expect.unreachable('it was taken');
  expect(refused.code).toBe('X_ACTION_ERRORS_INVALID');
  expect(refused.cause).toContain('native.shows');
  expect(refused.cause).toContain(why);
  expect(refused.fix).toContain('native: { shows: [');
});
