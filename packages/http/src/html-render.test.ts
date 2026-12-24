// Who is answered with a page: a browser, by its `Accept` or by the header only a browser can send.
// Everything else — a script, an API client, an agent — reads a problem document.

import { expect, test } from 'bun:test';
import { acceptsHtml } from './html-render';

const asks = (headers: Record<string, string>): boolean =>
  acceptsHtml(new Request('https://app.test/account', { headers }));
const NAVIGATE = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };

test.each<[string, Record<string, string>, boolean]>([
  ['a browser that names html', { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }, true],
  // A webview, a link opened by another program, a proxy that rewrote `Accept`: a person all the
  // same, who was shown `{"code":"X_UNAUTHENTICATED"}` instead of the sign-in page.
  ['a navigation that takes anything', { accept: '*/*', ...NAVIGATE }, true],
  ['a navigation that names no type', { ...NAVIGATE }, true],
  ['a navigation inside a frame', { accept: '*/*', ...NAVIGATE, 'sec-fetch-dest': 'iframe' }, true],
  ['a navigation that asks for JSON', { accept: 'application/json', ...NAVIGATE }, false],
  [
    'a navigation that asks for a problem document',
    { accept: 'application/problem+json', ...NAVIGATE },
    false,
  ],
  [
    'a bearer token beside a browser’s headers',
    { authorization: 'Bearer nope', ...NAVIGATE },
    false,
  ],
  ['a proxy’s basic sign-in on a navigation', { authorization: 'Basic dTpw', ...NAVIGATE }, true],
  ['fetch() in a page', { accept: '*/*', 'sec-fetch-mode': 'cors' }, false],
  ['fetch() of the same origin', { accept: '*/*', 'sec-fetch-mode': 'same-origin' }, false],
  ['an image', { accept: 'image/avif,*/*', 'sec-fetch-mode': 'no-cors' }, false],
  ['curl', { accept: '*/*' }, false],
  ['a client that sends neither header', {}, false],
])('%s', (_name, headers, html) => {
  expect(asks(headers)).toBe(html);
});
