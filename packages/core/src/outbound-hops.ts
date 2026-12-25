// Single responsibility: one attempt's hops — dial as `dial` says (screened and pinned, or named),
// under `redirect: 'follow'` take each 3xx by hand, re-screening and dropping credentials at an
// origin change, and choose a proxy per hop AFTER the screen. The platform's own `follow` dials
// unscreened: measured, a default redirect from a screened name reached loopback.

import type { DialResolve } from './outbound-dial';
import { publicUrlRefusal, screenDial } from './outbound-dial';
import type { OutboundSite, RedirectTarget } from './outbound-errors';
import {
  outboundHostBlocked,
  outboundRedirected,
  outboundTransportRedirected,
  outboundUnreachable,
} from './outbound-errors';
import { proxyFor } from './outbound-proxy';
import type { OutboundBody, OutboundFetch, OutboundInit, OutboundProxy } from './outbound-types';
import { OUTBOUND_MAX_REDIRECTS } from './outbound-types';

export interface HopCall {
  readonly site: OutboundSite;
  readonly url: URL;
  readonly method: string;
  /** As the caller spelled them; every rule below compares names lower-cased. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: OutboundBody | undefined;
  readonly dial: 'named' | 'public';
  readonly redirect: 'error' | 'follow';
  readonly local: boolean;
  readonly fetch: OutboundFetch;
  readonly resolve: DialResolve | undefined;
  readonly proxy: OutboundProxy | undefined;
}

/**
 * What a hop to ANOTHER origin may carry: an allow-list, never a strip-list. The fetch standard
 * strips `authorization` and `cookie`, but a vendor's own credential header (`x-api-key`) went
 * along to `http://169.254.169.254` in a probe — so everything else is dropped.
 */
const CROSS_ORIGIN_KEPT: ReadonlySet<string> = new Set(['accept', 'content-type', 'user-agent']);

const isRedirect = (status: number): boolean =>
  status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

/**
 * A path as a cause, `meta` or a log line may show it: the first segment, then only how long the
 * rest is. A webhook URL keeps its credential IN the path (`/services/T000/B000/XXXX`).
 */
export function redactedPath(pathname: string): string {
  const [first = '', ...rest] = pathname.split('/').filter((segment) => segment !== '');
  if (rest.length === 0) return `/${first}`;
  return `/${first}/…(${String(rest.join('/').length)} chars)`;
}

/** Where a URL of the APP's points, for a cause or `meta`: origin and the redacted path. */
const redactedUrl = (url: URL): string => `${url.origin}${redactedPath(url.pathname)}`;

/**
 * Where a URL the OTHER side chose points: its origin and nothing after it. A one-time link keeps
 * its value in the path, the query, the fragment or the userinfo, so not even a first segment.
 */
const remoteOrigin = (url: URL): string =>
  url.origin === 'null' ? 'an address with no origin' : url.origin;

/** A `Location` header, or the URL a transport ended on, as a refusal may say it. */
export const redirectTarget = (location: string | null, from: URL): RedirectTarget => {
  if (location === null) return { location: 'nowhere' };
  if (!URL.canParse(location, from)) return { location: 'an unparseable Location' };
  const next = new URL(location, from);
  return { location: remoteOrigin(next), sameOrigin: next.origin === from.origin };
};

interface Target {
  readonly url: string;
  readonly host?: string | undefined;
  readonly serverName?: string | undefined;
}

/**
 * The first hop as `dial` says; EVERY later hop screened as a public one, `'named'` included: the
 * app named the first host, never the one a redirect points at.
 */
async function targetFor(call: HopCall, url: URL, hop: number): Promise<Target> {
  if (call.dial === 'named' && hop === 0) return { url: url.href };
  const refusal = publicUrlRefusal(url, call.local);
  if (refusal !== undefined) {
    const named = hop === 0 ? redactedUrl(url) : remoteOrigin(url);
    throw outboundHostBlocked(call.site, `${named}: ${refusal}`);
  }
  const verdict = await screenDial(url, { resolve: call.resolve });
  if ('refused' in verdict) {
    throw outboundHostBlocked(
      call.site,
      `${url.host} resolves to a ${verdict.refused} address, and a public dial opens only public ones`,
    );
  }
  if ('unresolved' in verdict)
    throw outboundUnreachable(call.site, verdict.error ?? verdict.unresolved);
  return verdict.pin;
}

const discard = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel();
  } catch {
    // A redirect's body is nothing the caller waits for; its cancel failing is no failure.
  }
};

/** The response the last hop answered. A 3xx comes back as itself under `redirect: 'error'`. */
export async function sendHops(call: HopCall, signal: AbortSignal): Promise<Response> {
  let url = call.url;
  let method = call.method;
  let body = call.body;
  let headers: Record<string, string> = { ...call.headers };
  for (let hop = 0; ; hop += 1) {
    const target = await targetFor(call, url, hop);
    // After the screen, by the NAMED url: a refused host never reaches the app's resolver, and the
    // proxy is handed the approved address (`target.url`), so it resolves nothing itself. No
    // proxy, no await: a call without one keeps the microtask order its timer tests pin.
    const proxy =
      call.proxy === undefined ? undefined : await proxyFor(call.site, call.proxy, url, signal);
    const init: OutboundInit = {
      method,
      // Last: a pinned request is reached AS the name that was screened.
      headers:
        target.host === undefined
          ? headers
          : {
              ...Object.fromEntries(
                Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'host'),
              ),
              host: target.host,
            },
      ...(body === undefined ? {} : { body }),
      ...(target.serverName === undefined ? {} : { tls: { serverName: target.serverName } }),
      ...(proxy === undefined ? {} : { proxy }),
      signal,
      redirect: 'manual',
    };
    const response = await call.fetch(target.url, init);
    // A transport that ignored `redirect: 'manual'` dialled a hop no screen saw: never its answer.
    if (response.redirected) {
      await discard(response);
      throw outboundTransportRedirected(call.site, redirectTarget(response.url, url));
    }
    const location = response.headers.get('location');
    if (!isRedirect(response.status) || location === null || call.redirect === 'error') {
      return response;
    }
    await discard(response);
    // A Location no parser reads is still the vendor's answer: a redirect, never "no response".
    if (!URL.canParse(location, url) || hop + 1 > OUTBOUND_MAX_REDIRECTS) {
      throw outboundRedirected(call.site, response.status, redirectTarget(location, url));
    }
    const next = new URL(location, url);
    if (next.origin !== url.origin) {
      headers = Object.fromEntries(
        Object.entries(headers).filter(([name]) => CROSS_ORIGIN_KEPT.has(name.toLowerCase())),
      );
    }
    // 303 always, and 301/302 on a POST: the fetch standard re-sends as a GET with no body.
    if (response.status === 303 || (method === 'POST' && response.status <= 302)) {
      method = 'GET';
      body = undefined;
      headers = Object.fromEntries(
        Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'content-type'),
      );
    }
    url = next;
  }
}
