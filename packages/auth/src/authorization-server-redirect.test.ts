// The redirect match: byte for byte, except the port of an `http` loopback IP redirect
// (RFC 8252 §7.3). Every other difference — host, scheme, path, query, a name — is refused.

import { describe, expect, test } from 'bun:test';
import { isRegisteredRedirect } from './authorization-server-redirect';

const V4 = 'http://127.0.0.1/callback';
const V6 = 'http://[::1]/callback';

describe('isRegisteredRedirect', () => {
  test('a loopback IP redirect matches its registration on any port', () => {
    expect(isRegisteredRedirect([V4], 'http://127.0.0.1:49152/callback')).toBe(true);
    expect(isRegisteredRedirect([V6], 'http://[::1]:49152/callback')).toBe(true);
    expect(isRegisteredRedirect([V4], 'http://127.0.0.1:65535/callback')).toBe(true);
    // A registered port is no more binding than an absent one.
    expect(isRegisteredRedirect(['http://127.0.0.1:8080/callback'], V4)).toBe(true);
    expect(
      isRegisteredRedirect(['http://127.0.0.1:8080/callback'], 'http://127.0.0.1:1/callback'),
    ).toBe(true);
    expect(isRegisteredRedirect(['http://127.0.0.1?a=1'], 'http://127.0.0.1:5000?a=1')).toBe(true);
    expect(isRegisteredRedirect(['http://127.0.0.1'], 'http://127.0.0.1:5000')).toBe(true);
  });

  test('only the port is free: path, query, host and scheme still match exactly', () => {
    const refused = [
      'http://127.0.0.1:49152/other',
      'http://127.0.0.1:49152/callback/',
      'http://127.0.0.1:49152/Callback',
      'http://127.0.0.1:49152/callback?x=1',
      'http://127.0.0.1:49152/callback#frag',
      'http://127.0.0.1:49152',
      'http://[::1]:49152/callback',
      'http://127.0.0.2:49152/callback',
      'http://localhost:49152/callback',
      'https://127.0.0.1:49152/callback',
      'HTTP://127.0.0.1:49152/callback',
      'http://127.0.0.1.evil.test:49152/callback',
      'http://127.0.0.1:49152@evil.test/callback',
      'http://user@127.0.0.1:49152/callback',
      'http://127.0.0.1:65536/callback',
      'http://127.0.0.1:123456/callback',
      'http://127.0.0.1:/callback',
      'http://127.0.0.1:4a/callback',
      'http://127.0.0.1:-1/callback',
    ];
    for (const requested of refused) {
      expect(isRegisteredRedirect([V4], requested), requested).toBe(false);
    }
  });

  test('localhost is a name, not a loopback IP: exact match only (RFC 8252 §8.3)', () => {
    const registered = ['http://localhost/callback'];
    expect(isRegisteredRedirect(registered, 'http://localhost/callback')).toBe(true);
    expect(isRegisteredRedirect(registered, 'http://localhost:49152/callback')).toBe(false);
    expect(isRegisteredRedirect(registered, 'http://127.0.0.1:49152/callback')).toBe(false);
  });

  test('https and a non-loopback host keep the byte for byte match, port included', () => {
    const registered = ['https://app.test/callback', 'https://127.0.0.1/callback'];
    expect(isRegisteredRedirect(registered, 'https://app.test/callback')).toBe(true);
    expect(isRegisteredRedirect(registered, 'https://app.test:8443/callback')).toBe(false);
    expect(isRegisteredRedirect(registered, 'https://127.0.0.1:8443/callback')).toBe(false);
    expect(
      isRegisteredRedirect(['http://app.test/callback'], 'http://app.test:8080/callback'),
    ).toBe(false);
    expect(isRegisteredRedirect(registered, 'https://app.test:443/callback')).toBe(false);
  });

  test('no registration, no match', () => {
    expect(isRegisteredRedirect([], 'http://127.0.0.1:49152/callback')).toBe(false);
  });
});
