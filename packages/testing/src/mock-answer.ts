// How a mocked call ENDS: as the real `fetch` would. An abort refuses it with the signal's reason,
// before it is sent or while it waits. An answer the real one never hands back, a redirect it was
// asked to follow, is said as a warning, and followed from the next major.

import type { MockHandler } from './mock-route';
import type { TestWarning } from './test-warning';
import { warnTest } from './test-warning';

/** What `fetch` follows by itself; a 300 or a 304 is an answer. */
const FOLLOWED: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/**
 * The caller's own signal: `init`'s wins over a `Request`'s, and `init`'s `null` means none. One that is
 * `undefined` is not given, as in `fetch(request, { signal: options.signal })`: the `Request`'s stands.
 */
export const signalOf = (
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): AbortSignal | undefined => {
  if (init?.signal !== undefined) return init.signal ?? undefined;
  return input instanceof Request ? input.signal : undefined;
};

/** The line about an answer production never sees, or `undefined` for one it does. */
export function redirectWarning(request: Request, answer: Response): TestWarning | undefined {
  const location = answer.headers.get('location');
  if (location === null || !FOLLOWED.has(answer.status)) return undefined;
  if (request.redirect === 'manual') return undefined;
  const real = request.redirect === 'error' ? 'refuses it' : 'follows it';
  return {
    cause: `${request.method} ${request.url} was answered ${answer.status} by a mock, and the call's redirect mode is '${request.redirect}': the real fetch ${real}, so the code under test read an answer production never hands it`,
    fix: `mockFetch('${request.url}', () => new Response('<what ${location} answers>'))   # a mock is not followed: answer with the page at the end; or fetch(url, { redirect: 'manual' }) where the code reads the redirect itself`,
  };
}

/**
 * The handler's answer, unless `signal` aborts first. Asked at once, so a list is answered in call
 * order; a call aborted before it was sent asks nothing, and takes no answer from one.
 */
export async function answerMock(
  handler: MockHandler,
  request: Request,
  signal: AbortSignal | undefined,
): Promise<Response> {
  if (signal?.aborted === true) throw signal.reason;
  const ask = async (): Promise<Response> => handler(request);
  if (signal === undefined) return judged(request, await ask());
  const aborted = Promise.withResolvers<never>();
  const abort = (): void => aborted.reject(signal.reason);
  // Before the handler is asked, which may abort the call itself; and first in the race, where an
  // answer it gave all the same would win over the abort.
  signal.addEventListener('abort', abort, { once: true });
  try {
    return judged(request, await Promise.race([aborted.promise, ask()]));
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

const judged = (request: Request, answer: Response): Response => {
  const warning = redirectWarning(request, answer);
  if (warning !== undefined) warnTest(warning);
  return answer;
};
