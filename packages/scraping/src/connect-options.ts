// What `remoteBrowser({ options })` may hand the launcher's `connect()`. The CONNECTION is the
// driver's — its own socket to the URL this session resolved (`cdp-socket.ts`) — so the options
// that would choose another one are refused when the driver is declared, and `headers` ride the
// socket's upgrade instead of the library's.

import { headersProblem } from './cdp-socket-handshake';
import { connectOptionsInvalid } from './error-throws-session';

/**
 * puppeteer's connection selectors — "exactly one of browserWSEndpoint, browserURL, transport or
 * channel". Any of them beside the driver's transport attaches CDP to a browser other than the one
 * this run rented, or is refused by the library at the first attach.
 */
export const RESERVED_CONNECT_OPTIONS: readonly string[] = [
  'transport',
  'browserWSEndpoint',
  'browserURL',
  'channel',
];

export interface ConnectOptions {
  /** Everything else, passed through to `connect()` beside the driver's `transport`. */
  readonly passthrough: Readonly<Record<string, unknown>>;
  /** `options.headers`, sent on the socket's upgrade. */
  readonly headers: Readonly<Record<string, string>>;
}

/** Splits and screens the caller's options; `X_SCRAPE_LAUNCH_ARGS_INVALID` on a refusal. */
export function connectOptions(
  options: Readonly<Record<string, unknown>> | undefined,
): ConnectOptions {
  const { headers = {}, ...passthrough } = options ?? {};
  for (const name of RESERVED_CONNECT_OPTIONS) {
    if (Object.hasOwn(passthrough, name)) {
      throw connectOptionsInvalid(
        `sets ${name}, which chooses the connection this driver dials itself`,
      );
    }
  }
  if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) {
    throw connectOptionsInvalid('sets headers to something that is not a header record');
  }
  const problem = headersProblem(headers as Record<string, unknown>);
  if (problem !== undefined) throw connectOptionsInvalid(problem);
  return { passthrough, headers: headers as Record<string, string> };
}
