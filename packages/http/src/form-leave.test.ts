// A form of ours that lands on another origin. What is pinned: the post is never answered by a
// redirect `form-action 'self'` would stop, the page that leads on leads only where the handler
// answered, and everything that is not a browser's own form post is answered as it always was.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { type FrozenClock, frozenClock, keyedFingerprint, readCookie } from '@ultimat3/core';
import { installClock } from '@ultimat3/core/adapter';
import { FRAMEWORK_CATALOGS, registerCatalog, resetCatalogs } from '@ultimat3/i18n';
import { defineHttpConfig } from './config';
import { redirect } from './response';
import type { Route } from './router';
import { httpServer } from './server';

const PAY = 'https://pay.test/begin?state=a%26b&note="<x>';
const PAY_READ = new URL(PAY).href;
const FORM = {
  accept: 'text/html,application/xhtml+xml',
  'content-type': 'application/x-www-form-urlencoded',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'navigate',
  cookie: 'x-theme=dark',
};

/** One action whose handler answers whatever the test says, and how often it ran. */
const world = (config: Parameters<typeof defineHttpConfig>[0] = {}) => {
  const state = {
    to: PAY,
    status: 303 as 302 | 303 | 307,
    ran: 0,
    own: undefined as string | undefined,
  };
  const go: Route = {
    method: 'POST',
    path: '/api/go',
    meta: { name: 'go', auth: 'public' },
    handler: (_request, ctx) => {
      state.ran += 1;
      ctx.headers.append('set-cookie', 'from_ctx=1; Path=/');
      const answer = redirect(state.to, state.status);
      if (state.own === undefined) return answer;
      return new Response(null, {
        status: answer.status,
        headers: { location: state.to, 'set-cookie': state.own },
      });
    },
  };
  // A catch-all of the app's: it may not stand in the framework's address.
  const rest: Route = {
    method: 'GET',
    path: '/*rest',
    meta: { name: 'rest', auth: 'public' },
    handler: () => new Response('the app'),
  };
  const server = httpServer({
    routes: [go, rest],
    role: 'web',
    config: defineHttpConfig({
      // Production's: in development the policy only reports, which is why nobody met this there.
      dev: false,
      rateLimit: { scope: 'process' },
      trustProxy: true,
      trustedProxyHops: 1,
      ...config,
    }),
  });
  const send = (
    headers: Record<string, string> = {},
    path = '/api/go',
    method = 'POST',
  ): Promise<Response> => {
    const proxy = { 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.7' };
    // An empty one is a header the browser does not send.
    const sent = Object.entries({ ...proxy, ...FORM, ...headers }).filter(
      ([, value]) => value !== '',
    );
    const body = method === 'POST' ? { body: 'plan=pro' } : {};
    return server.fetch(new Request(`http://app.test${path}`, { method, headers: sent, ...body }));
  };
  /** What the browser does next: the address it was sent to, with the cookies it was given. */
  const follow = (answer: Response, cookies?: string): Promise<Response> =>
    send({ cookie: cookies ?? kept(answer) }, answer.headers.get('location') ?? '', 'GET');
  return { state, send, follow };
};

const kept = (answer: Response): string =>
  answer.headers
    .getSetCookie()
    .map((line) => line.split(';', 1)[0])
    .join('; ');

const refreshOf = (page: string): string | undefined =>
  /<meta http-equiv="refresh" content="0;url=([^"]*)">/.exec(page)?.[1];
const linkOf = (page: string): string | undefined => /<a href="([^"]*)"/.exec(page)?.[1];
const ESCAPED = PAY_READ.replaceAll('&', '&amp;');

let clock: FrozenClock;
let undoClock: () => void;
beforeEach(() => {
  clock = frozenClock('2026-12-25T12:00:00Z');
  undoClock = installClock(clock);
});
afterEach(() => {
  resetCatalogs();
  undoClock();
});

describe('a form post that lands on another origin', () => {
  test('is answered with an address of this origin, and that page leads on', async () => {
    const { state, send, follow } = world();
    const posted = await send();
    expect(posted.status).toBe(303);
    const location = posted.headers.get('location') ?? '';
    expect(location).toMatch(/^\/_x\/leave\?id=[0-9a-f-]{36}$/);
    // The post's own answer says neither where it leads nor anything of the target's.
    expect(posted.headers.get('cache-control')).toBe('no-store');

    const page = await follow(posted);
    expect(page.status).toBe(200);
    const text = await page.text();
    expect(refreshOf(text)).toBe(ESCAPED);
    expect(linkOf(text)).toBe(ESCAPED);
    expect(text).toContain('Continue to pay.test');
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    // The policy that made this necessary stands on the page too.
    expect(page.headers.get('content-security-policy')).toContain("form-action 'self'");

    // A reload leads on again, and neither it nor the back button runs the action a second time.
    expect(refreshOf(await (await follow(posted)).text())).toBe(ESCAPED);
    expect(state.ran).toBe(1);
  });

  test('its target waits in a cookie no other host can plant and no script can read', async () => {
    const posted = await world().send();
    const line = posted.headers.getSetCookie().find((one) => one.startsWith('__Host-x_leave_'));
    expect(line).toContain('; Max-Age=60; Path=/; HttpOnly; Secure; SameSite=Lax');
    expect(line).not.toContain('Domain');
  });

  test('keeps what the handler set beside the redirect', async () => {
    const { state, send } = world();
    state.own = 'own=2; Path=/';
    const cookies = (answer: Response) =>
      answer.headers.getSetCookie().map((one) => one.split(';', 1)[0]);
    expect(cookies(await send())).toEqual(expect.arrayContaining(['own=2', 'from_ctx=1']));
    // Without a cookie to rely on, the page itself carries them.
    expect(cookies(await send({ cookie: '' }))).toEqual(
      expect.arrayContaining(['own=2', 'from_ctx=1']),
    );
  });

  test('is mounted where the app is', async () => {
    const { send, follow } = world({ basePath: '/shop/' });
    const posted = await send({}, '/shop/api/go');
    expect(posted.headers.get('location')).toStartWith('/shop/_x/leave?id=');
    expect(refreshOf(await (await follow(posted)).text())).toBe(ESCAPED);
    // With nowhere left to lead, the way back is the app's start page and not the host's.
    const over = await send({}, '/shop/_x/leave', 'GET');
    expect([over.status, linkOf(await over.text())]).toEqual([410, '/shop/']);
  });

  test('speaks the language of the request', async () => {
    registerCatalog('es', FRAMEWORK_CATALOGS['es'] ?? {});
    const { send, follow } = world();
    const posted = await send();
    const page = await send(
      { cookie: kept(posted), 'accept-language': 'es' },
      posted.headers.get('location') ?? '',
      'GET',
    );
    const text = await page.text();
    expect(text).toContain('<html lang="es">');
    expect(text).toContain('Continuar en pay.test');
    expect(await (await follow(posted)).text()).toContain('<html lang="en">');
  });
});

describe('where a cookie cannot be relied on, the page answers the post itself', () => {
  const direct = async (answer: Response, target = ESCAPED): Promise<void> => {
    expect(answer.status).toBe(200);
    expect(answer.headers.get('location')).toBeNull();
    expect(answer.headers.get('cache-control')).toBe('no-store');
    expect(answer.headers.get('referrer-policy')).toBe('no-referrer');
    expect(answer.headers.getSetCookie().join()).not.toContain('x_leave');
    expect(refreshOf(await answer.text())).toBe(target);
  };

  test('a browser that sent no cookie may keep none', async () => {
    await direct(await world().send({ cookie: '' }));
  });

  test('a target too long for one, and one more than the unread ones leave room for', async () => {
    const { state, send } = world();
    state.to = `https://pay.test/begin?request=${'a'.repeat(2048)}`;
    await direct(await send(), state.to);
    state.to = PAY;
    const unread = `__Host-x_leave_${crypto.randomUUID()}=${'a'.repeat(1950)}`;
    await direct(await send({ cookie: unread }));
  });

  test('plain http on a host that is not this machine: the browser would drop a Secure cookie', async () => {
    const { send } = world();
    await direct(await send({ 'x-forwarded-proto': 'http' }));
  });
});

describe('nobody but the action says where it leads', () => {
  test('a link a stranger writes leads nowhere, whatever it names', async () => {
    const { send } = world();
    const id = crypto.randomUUID();
    for (const query of [
      '',
      `?id=${id}`,
      `?id=${id}&url=${encodeURIComponent('https://evil.test')}`,
    ]) {
      const answer = await send({}, `/_x/leave${query}`, 'GET');
      expect(answer.status).toBe(410);
      const text = await answer.text();
      expect(refreshOf(text)).toBeUndefined();
      expect(linkOf(text)).toBe('/');
      expect(text).not.toContain('evil.test');
      expect(answer.headers.get('cache-control')).toBe('no-store');
    }
  });

  test('one tab does not lead where another tab was sent', async () => {
    const { state, send, follow } = world();
    const first = await send();
    state.to = 'https://other.test/';
    const second = await send();
    const both = `${kept(first)}; ${kept(second)}`;
    expect(refreshOf(await (await follow(first, both)).text())).toBe(ESCAPED);
    expect(refreshOf(await (await follow(second, both)).text())).toBe('https://other.test/');
  });

  /** What a page of this app was given, taken apart, for a test to put together wrongly. */
  const given = async (send: ReturnType<typeof world>['send']) => {
    const posted = await send();
    const id = posted.headers.get('location')?.split('id=')[1] ?? '';
    const [deadline = '', mark = ''] = (
      readCookie(kept(posted), `__Host-x_leave_${id}`) ?? ''
    ).split('.');
    return { id, deadline, mark };
  };
  const asked = (send: ReturnType<typeof world>['send'], id: string, value: string) =>
    send(
      { cookie: `__Host-x_leave_${id}=${encodeURIComponent(value)}` },
      `/_x/leave?id=${id}`,
      'GET',
    );

  test('a cookie somebody else wrote is not followed, whatever it borrows from a real one', async () => {
    const { send } = world();
    const { id, deadline, mark } = await given(send);
    // The control: the parts are put together as the app does.
    expect((await asked(send, id, `${deadline}.${mark}.${PAY_READ}`)).status).toBe(200);
    for (const value of [
      'https://evil.test/',
      `${deadline}.${mark}.https://evil.test/`,
      `${Number(deadline) + 600}.${mark}.${PAY_READ}`,
      `${deadline}.h1:00000000:${'0'.repeat(32)}.${PAY_READ}`,
      `${deadline}..${PAY_READ}`,
      '%',
    ]) {
      const answer = await asked(send, id, value);
      expect([value, answer.status]).toEqual([value, 410]);
      expect(await answer.text()).not.toContain('evil.test');
    }
    // A real one under another submission's name.
    const other = crypto.randomUUID();
    expect((await asked(send, other, `${deadline}.${mark}.${PAY_READ}`)).status).toBe(410);
  });

  test('a value longer than any the app writes is read no further, whatever mark it carries', async () => {
    const { send } = world();
    const statusOf = async (length: number): Promise<number> => {
      const id = crypto.randomUUID();
      const deadline = clock.now().getTime() / 1000 + 30;
      const target = 'https://pay.test/'.padEnd(length, 'a');
      const mark = keyedFingerprint([id, deadline, target], 'http.form-leave');
      return (await asked(send, id, `${deadline}.${mark}.${target}`)).status;
    };
    expect([await statusOf(1_900), await statusOf(2_048)]).toEqual([200, 410]);
  });

  test('what the app wrote is judged again when it is read', async () => {
    const { send } = world();
    const answers: [string, number][] = [];
    for (const target of [
      PAY_READ,
      'http://pay.test/begin',
      'javascript:alert(1)',
      'data:text/html,x',
      '//evil.test',
      'https://app.test/x',
    ]) {
      const id = crypto.randomUUID();
      const deadline = clock.now().getTime() / 1000 + 30;
      const mark = keyedFingerprint([id, deadline, target], 'http.form-leave');
      const answer = await asked(send, id, `${deadline}.${mark}.${target}`);
      answers.push([target, answer.status]);
    }
    // The first is the control: this is how the app writes one.
    expect(answers.map(([, status]) => status)).toEqual([200, 410, 410, 410, 410, 410]);
  });

  test('a minute after the post it leads nowhere, whatever the browser kept', async () => {
    const { send, follow } = world();
    const posted = await send();
    clock.advance(59_000);
    expect((await follow(posted)).status).toBe(200);
    clock.advance(1_000);
    expect((await follow(posted)).status).toBe(410);
  });
});

describe('the redirect stays as it was', () => {
  const asBefore = async (answer: Response, location: string, status = 303): Promise<void> => {
    expect(answer.status).toBe(status);
    expect(answer.headers.get('location')).toBe(location);
  };

  test.each([
    ['a path of this site', '/done'],
    ['this site in full, behind a TLS proxy', 'https://app.test/done'],
    ['a host with no scheme, which nobody chose', '//evil.test/x'],
    ['a scheme that is no place to go', 'javascript:alert(1)'],
    ['a step down to plain http', 'http://pay.test/begin'],
  ])('%s', async (_what, to) => {
    const { state, send } = world();
    state.to = to;
    await asBefore(await send(), to);
  });

  test('the client router is still handed the address itself', async () => {
    const answer = await world().send({
      'x-ultimate-navigation': 'soft',
      'sec-fetch-mode': 'cors',
    });
    expect(answer.status).toBe(204);
    expect(answer.headers.get('x-ultimate-location')).toBe(PAY);
  });

  test.each([
    ['a script', { 'sec-fetch-mode': 'cors' }],
    [
      'a page of another origin, under its own policy',
      { 'sec-fetch-site': 'cross-site', authorization: 'Bearer x' },
    ],
    ['a client that asks for no page', { accept: 'application/json', 'sec-fetch-mode': 'cors' }],
    ['a body that is no form', { 'content-type': 'application/json' }],
  ])('%s', async (_what, headers) => {
    await asBefore(await world().send(headers), PAY);
  });

  test('a 307 sends the form itself on, which no page can', async () => {
    const { state, send } = world();
    state.status = 307;
    await asBefore(await send(), PAY, 307);
  });
});

test('a native app on this machine is led to over http, from a page served over https', async () => {
  const { state, send, follow } = world();
  state.to = 'http://127.0.0.1:5173/callback?code=c';
  expect(refreshOf(await (await follow(await send())).text())).toBe(state.to);
});
