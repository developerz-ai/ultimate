// Single responsibility: is a requested `redirect_uri` one the client registered. Byte for byte,
// with the one exception RFC 8252 §7.3 makes mandatory: a native client binds an ephemeral port,
// so `http` on a loopback IP literal matches its registration on any port.

/**
 * `http://127.0.0.1` or `http://[::1]`, an optional port, then the rest. Read off the raw string,
 * never a parsed URL: nothing is normalised, and userinfo (`http://127.0.0.1:80@evil.test/`) or a
 * longer host (`http://127.0.0.1.evil.test/`) cannot pass, since the rest starts a path or query.
 * `localhost` is absent on purpose: a name is resolved by the machine (RFC 8252 §8.3), so it keeps
 * the exact match.
 */
const LOOPBACK_IP_REDIRECT = /^(http:\/\/(?:127\.0\.0\.1|\[::1\]))(?::(\d{1,5}))?((?:[/?].*)?)$/s;

interface LoopbackRedirect {
  readonly origin: string;
  readonly rest: string;
}

function loopbackRedirect(uri: string): LoopbackRedirect | null {
  const match = LOOPBACK_IP_REDIRECT.exec(uri);
  if (match === null) return null;
  const [, origin = '', port, rest = ''] = match;
  if (port !== undefined && Number(port) > 65_535) return null;
  return { origin, rest };
}

/** Whether `requested` is in `registered`: exact, or a loopback IP redirect differing only by port. */
export function isRegisteredRedirect(registered: readonly string[], requested: string): boolean {
  // Not a secret, so `===`.
  if (registered.includes(requested)) return true;
  const asked = loopbackRedirect(requested);
  if (asked === null) return false;
  return registered.some((uri) => {
    const known = loopbackRedirect(uri);
    return known !== null && known.origin === asked.origin && known.rest === asked.rest;
  });
}
