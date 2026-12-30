// `allowHosts`, as a decision every browser driver asks before a request leaves — never a note in a
// README. A headless browser inside your network is the widest SSRF surface an app can own: one
// injected `<img src="http://169.254.169.254/…">` on a page you do not control is a credential
// read.
//
// In core because two tier-5 packages drive a browser (`scraping`, and `cli`'s `x shot`) and
// neither may import the other; two copies of this rule would be two answers to "may it leave".

import { classifyAddress } from './address-class';

export type HostRule = string;

/** The one spelling that means "every host", written out so it is visible in review. */
export const ANY_HOST: HostRule = '*';

/**
 * Schemes with no host to match. `about:blank` is where every browser starts, `data:` and `blob:`
 * never leave the process — refusing them would refuse the first page load of every run.
 */
const HOSTLESS_SCHEMES = new Set(['about:', 'data:', 'blob:']);

/**
 * The schemes a host rule speaks of. Any other is refused, `'*'` included: `chrome://version` prints the
 * browser's own command line and profile path, `s3://` is opened by Bun's `fetch` with this process's
 * credentials, and `javascript:` is code EXECUTED in the open document's origin, with the session's
 * cookies in scope: `javascript:fetch('/admin').then(post_elsewhere)` is a same-origin read on an
 * allow-listed site. That one has no host either, which is why "no host, therefore allowed" is a list
 * (`HOSTLESS_SCHEMES`) and never a rule; `page.eval` is the declared seam.
 */
const WEB_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);

export interface HostDecision {
  readonly allowed: boolean;
  /** The host the URL resolved to, `''` for a hostless scheme. */
  readonly host: string;
}

/**
 * `example.com` matches that host EXACTLY. `*.example.com` matches any subdomain and NOT the
 * apex — the two are written separately on purpose: an allow list that silently included every
 * subdomain would let a `cdn-user-content.example.com` (whose contents somebody else controls)
 * through a rule an author wrote for the apex.
 */
export function hostMatches(host: string, rule: HostRule): boolean {
  if (rule === ANY_HOST) return true;
  const normalised = host.toLowerCase();
  const cleaned = rule.trim().toLowerCase();
  if (cleaned.startsWith('*.')) {
    const suffix = cleaned.slice(1);
    return normalised.endsWith(suffix) && normalised.length > suffix.length;
  }
  return normalised === cleaned;
}

/** A rule that names a CLASS of hosts rather than one — the two spellings `hostMatches` widens. */
const isWildcard = (rule: HostRule): boolean => {
  const cleaned = rule.trim();
  return cleaned === ANY_HOST || cleaned.startsWith('*.');
};

/**
 * `localhost` and every `*.localhost` (RFC 6761 §6.3), trailing dot or not: loopback by NAME, so no
 * resolver is needed to know it — and Chrome ≥ 72 sends these straight past `--proxy-server`
 * (its implicit bypass rules), the one case where a session's egress proxy screened nothing. Part
 * of the floor below for that reason: a wildcard never admits one, an exact rule still does.
 */
const isLocalhostName = (host: string): boolean => {
  const name = host.toLowerCase().replace(/\.$/, '');
  return name === 'localhost' || name.endsWith('.localhost');
};

/**
 * The address-class FLOOR. A wildcard means "any site", and an address literal inside the network
 * — loopback, RFC 1918, link-local, the metadata endpoint — or a `localhost` name is not a site: it is the request this
 * module's header names. So a wildcard never admits one, and the opt-out is NAMING it: an exact
 * rule (`'127.0.0.1'`, `'[::1]'`) is a line a reviewer can see, which `'*'` is not.
 *
 * What this cannot do is see through a NAME. `allowHosts: ['*']` still admits a hostname that
 * resolves inward, because this function is synchronous and has no resolver — pinning the
 * resolved address belongs to the driver that opens the connection, as `@ultimat3/jobs`'
 * `webhook-target.ts` does for a webhook. The URL parser has already folded the numeric
 * spellings (`2130706433`, `0x7f.1`) to dotted form, so they are classified as what they are.
 */
function admits(host: string, rule: HostRule): boolean {
  if (!hostMatches(host, rule)) return false;
  if (!isWildcard(rule)) return true;
  if (isLocalhostName(host)) return false;
  const kind = classifyAddress(host);
  return kind === undefined || kind === 'public';
}

/**
 * Fails CLOSED: a URL that cannot be parsed is refused. A driver handed a malformed request has
 * no way to know where it would have gone, and "we could not tell, so we let it through" is the
 * decision that makes the whole list advisory.
 */
export function hostDecision(url: string, allowHosts: readonly HostRule[]): HostDecision {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { allowed: false, host: '' };
  }
  // The PARSED scheme, never the text before the colon: a URL drops a line break and a leading space,
  // so `java\nscript://ok.test/` read as text was a scheme nobody had refused.
  if (HOSTLESS_SCHEMES.has(parsed.protocol)) return { allowed: true, host: '' };
  if (!WEB_SCHEMES.has(parsed.protocol)) return { allowed: false, host: '' };
  const host = parsed.hostname;
  if (host === '') return { allowed: false, host };
  return { allowed: allowHosts.some((rule) => admits(host, rule)), host };
}
