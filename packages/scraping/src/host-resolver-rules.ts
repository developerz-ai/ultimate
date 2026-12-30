// `allowHosts` at the browser's own RESOLVER, for a browser this package launches. Interception
// never pauses a WebSocket, nor what `<script type="speculationrules">` loads ahead of a click: on
// Chrome 159 both reached a host nobody listed. Chrome asks these rules of every name and every
// address literal it dials, so what interception cannot see still finds no host to dial.

import type { HostRule } from '@ultimat3/core';
import { ANY_HOST } from '@ultimat3/core';

/** A caller that maps hosts itself keeps its map: Chrome reads one switch, the last. */
export const HOST_MAP_SWITCHES: ReadonlySet<string> = new Set([
  'host-resolver-rules',
  'host-rules',
]);

/** What `'*'` never admits and Chrome can be told by name. A list, not a class: no ranges here. */
const NEVER_ANY_HOST = [
  'localhost',
  '*.localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '169.254.169.254',
];

/** A rule is one host pattern; a comma or a space in it would be the start of another rule. */
const ONE_PATTERN = /^[a-z0-9.*:_-]+$/;

/** Chrome matches an IPv6 literal without its brackets. */
const patternOf = (rule: HostRule): string =>
  rule
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');

export function hostResolverRules(allowHosts: readonly HostRule[]): string {
  const patterns = allowHosts.map(patternOf).filter((pattern) => ONE_PATTERN.test(pattern));
  if (patterns.includes(ANY_HOST)) {
    return NEVER_ANY_HOST.filter((host) => !patterns.includes(host))
      .map((host) => `MAP ${host} ~NOTFOUND`)
      .join(', ');
  }
  return ['MAP * ~NOTFOUND', ...patterns.map((pattern) => `EXCLUDE ${pattern}`)].join(', ');
}
