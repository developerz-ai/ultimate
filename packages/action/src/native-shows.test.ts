// `native.shows` over the real pipeline: an outage the action names comes back to its form, and is a failure
// all the same for the monitor, the log and every caller that is no form.

import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  defineError,
  installLogSink,
  isUltimateError,
  memoryErrorReporter,
  resetErrorReporting,
} from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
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

const SlowError = defineError({
  code: 'X_TEST_NATIVE_SHOWS_SLOW',
  status: 504,
  title: 'action native-shows fixture: the service behind it gave no answer',
  ...fixture,
});

const monitor = memoryErrorReporter();
let logged: string[] = [];
let quiet: () => void = () => undefined;
beforeEach(() => {
  resetErrorReporting();
  monitor.reset();
  installErrorReporter(monitor);
  logged = [];
  quiet = installLogSink((line) => void logged.push(line));
});
afterEach(() => {
  quiet();
  resetErrorReporting();
});

const connecting = (shows?: readonly string[], fails: new () => Error = DownError) =>
  action({
    input: t.object({ name: t.string }),
    output: t.object({ id: t.string }),
    policy: allow(),
    native: { success: () => '/done', echo: ['name'], ...(shows === undefined ? {} : { shows }) },
    handle: () => {
      throw new fails();
    },
  }).named('connectService');

/** One post, of the form unless said otherwise, and what the app's own sink, the monitor and the log heard of it. */
async function posted(
  target: ReturnType<typeof connecting>,
  { form = true, lost = false }: { readonly form?: boolean; readonly lost?: boolean } = {},
) {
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
        ...(lost ? {} : { referer: 'http://dev.test/services/new' }),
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
    reported: monitor.events.length,
    logged: logged.filter((line) => line.includes('X_TEST_NATIVE_SHOWS_')).length,
  };
}

test('an outage the action names lands on its form with the code, and is reported as a failure', async () => {
  const shown = await posted(connecting([DownError.code]));
  expect(shown).toMatchObject({ status: 303, page: '/services/new' });
  // With what was typed, as any refused form has it.
  expect(shown.answer).toMatchObject({
    outcome: 'refusal',
    code: DownError.code,
    values: { name: 'Ada' },
  });
  expect(shown).toMatchObject({ heard: [DownError.code], reported: 1, logged: 1 });
});

test('with no page to land on it is the error page, and reported once', async () => {
  expect(await posted(connecting([DownError.code]), { lost: true })).toMatchObject({
    status: 502,
    answer: null,
    heard: [DownError.code],
    reported: 1,
    logged: 1,
  });
});

test('no other caller hears anything else, and an outage nobody named keeps the error page', async () => {
  expect(await posted(connecting([DownError.code]), { form: false })).toMatchObject({
    status: 502,
    answer: null,
    heard: [DownError.code],
  });
  expect(await posted(connecting())).toMatchObject({ status: 502, answer: null });
  // Each by its own name: another one of 500 and over opens nothing.
  expect(await posted(connecting([DownError.code], SlowError))).toMatchObject({
    status: 504,
    answer: null,
  });
  // A refusal is shown as ever, and is no failure: nobody is told.
  expect(await posted(connecting([DownError.code], FullError))).toMatchObject({
    status: 303,
    answer: { code: FullError.code },
    heard: [],
  });
});

test.each([
  [
    'a refusal, which a form shows anyway',
    [FullError.code, DownError.code],
    'answers 409',
    `native: { shows: ['${DownError.code}'] }`,
  ],
  [
    'a code nobody declared',
    ['X_TEST_NATIVE_SHOWS_NEVER'],
    'no registered HTTP status',
    "defineError({ code: 'X_TEST_NATIVE_SHOWS_NEVER', title, status: 503,",
  ],
  [
    'one code twice',
    [DownError.code, DownError.code],
    'listed twice',
    `native: { shows: ['${DownError.code}'] }`,
  ],
  [
    'no list',
    DownError.code as unknown as readonly string[],
    'not an array',
    `native: { shows: ['${DownError.code}'] }`,
  ],
])(
  '%s is refused where the action is declared, with the edit that mends it',
  (_, shows, why, fix) => {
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
    expect(refused.fix).toStartWith(fix);
  },
);
