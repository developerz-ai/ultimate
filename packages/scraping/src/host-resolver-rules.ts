// `allowHosts` at the browser's own RESOLVER, for a browser this package launches. Interception
// never pauses a WebSocket, nor what `<script type="speculationrules">` loads ahead of a click: on
// Chrome 159 both reached a host nobody listed. Chrome asks these rules of every name and every
// address literal it dials, so what interception cannot see still finds no host to dial.

import type { HostRule } from '@ultimat3/core';
import { ANY_HOST, hostDecision, hostMatches } from '@ultimat3/core';

/** A caller that maps hosts itself keeps its map: Chrome reads one switch, the last. */
export const HOST_MAP_SWITCHES: ReadonlySet<string> = new Set([
  'host-resolver-rules',
  'host-rules',
]);

/**
 * What `'*'` never admits and Chrome can be told by name. Its rules take names and patterns, no
 * address ranges: a WebSocket to another private address is open under `'*'`, and the wiki says so.
 */
const NEVER_ANY_HOST = [
  'localhost',
  '*.localhost',
  // The same names to Chrome's resolver, and others to these rules.
  'localhost.',
  '*.localhost.',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '169.254.169.254',
];

/**
 * One host, or `*.` and one: a comma or a space would start another rule, and a `*` anywhere else is
 * a letter to `hostMatches` and any text at all to Chrome, where `shop*.test` found `shopevil.test`.
 */
const ONE_PATTERN = /^(?:\*\.)?[a-z0-9.:_[\]-]+$/;

/**
 * Whether the interception admits a host by this rule. One it never does (`*.localhost`, `*.0.0.1`,
 * `::1` with no brackets) would be a host that only Chrome's own dials reach.
 */
const admitsAHost = (rule: string): boolean =>
  ONE_PATTERN.test(rule) && hostDecision(`http://${rule.replace(/^\*/, 'x')}/`, [rule]).allowed;

export function hostResolverRules(allowHosts: readonly HostRule[]): string {
  const rules = allowHosts.map((rule) => rule.trim().toLowerCase());
  // Chrome matches an IPv6 literal without its brackets.
  const patterns = rules.filter(admitsAHost).map((rule) => rule.replace(/^\[|\]$/g, ''));
  // As it is written, for `hostMatches` reads it so: `' * '` lists no host there, and none here.
  if (allowHosts.includes(ANY_HOST)) {
    const never = NEVER_ANY_HOST.filter((host) => !patterns.includes(host));
    // `app.localhost` is one host of `*.localhost`: Chrome asks the exclusions first.
    const named = patterns.filter((host) => never.some((rule) => hostMatches(host, rule)));
    return [
      ...never.map((host) => `MAP ${host} ~NOTFOUND`),
      ...named.map((host) => `EXCLUDE ${host}`),
    ].join(', ');
  }
  return ['MAP * ~NOTFOUND', ...patterns.map((pattern) => `EXCLUDE ${pattern}`)].join(', ');
}
