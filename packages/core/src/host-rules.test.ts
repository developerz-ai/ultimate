import { describe, expect, test } from 'bun:test';
import { ANY_HOST, hostDecision, hostMatches } from './host-rules';

describe('unit · allowHosts matching', () => {
  test('an exact rule matches that host and NOT its subdomains', () => {
    expect(hostMatches('example.com', 'example.com')).toBe(true);
    // The half that matters: a rule written for the apex must not admit a subdomain whose
    // contents somebody else controls.
    expect(hostMatches('cdn-user-content.example.com', 'example.com')).toBe(false);
  });

  test('a wildcard rule matches subdomains and NOT the apex', () => {
    expect(hostMatches('api.example.com', '*.example.com')).toBe(true);
    expect(hostMatches('example.com', '*.example.com')).toBe(false);
    expect(hostMatches('notexample.com', '*.example.com')).toBe(false);
  });

  test('case and surrounding space do not decide access', () => {
    expect(hostMatches('EXAMPLE.com', ' Example.COM ')).toBe(true);
  });

  test(`${ANY_HOST} matches everything, and is the only spelling that does`, () => {
    expect(hostMatches('anything.test', ANY_HOST)).toBe(true);
  });
});

describe('unit · the decision fails CLOSED', () => {
  test('a URL that cannot be parsed is refused', () => {
    // "We could not tell where it was going, so we let it through" is what makes an allow list
    // advisory. The SSRF case is exactly the malformed one.
    expect(hostDecision('http://[not a url', ['example.com'])).toEqual({
      allowed: false,
      host: '',
    });
  });

  test('an unlisted host is refused and the decision names it', () => {
    expect(hostDecision('http://169.254.169.254/latest/meta-data/', ['example.com'])).toEqual({
      allowed: false,
      host: '169.254.169.254',
    });
  });

  test('a hostless scheme is allowed — every run starts on about:blank', () => {
    expect(hostDecision('about:blank', []).allowed).toBe(true);
    expect(hostDecision('data:text/html,<p>x', []).allowed).toBe(true);
  });

  test('a URL that parses with an empty host is refused, even under the any-host rule', () => {
    // `file:///x` parses, and its hostname is ''. No rule can be about a host that is not there, so
    // the wildcard must not read as "everything, including nothing".
    expect(hostDecision('file:///etc/passwd', [ANY_HOST])).toEqual({ allowed: false, host: '' });
  });

  test('an empty allow list admits nothing', () => {
    expect(hostDecision('https://example.com/', []).allowed).toBe(false);
  });

  test('javascript: is REFUSED, on every allow list including the wildcard one', () => {
    // It sat on the same line as about:/data:/blob: because it has no host either — but "no host"
    // is where the resemblance ends: the other three are inert content, and this one executes in
    // the page's origin with the session's cookies. An allow list cannot say anything about it,
    // so the fail-closed answer is the only honest one.
    expect(hostDecision('javascript:fetch("/admin").then(r=>r.text())', [ANY_HOST])).toEqual({
      allowed: false,
      host: '',
    });
    expect(hostDecision('JavaScript:alert(1)', ['example.com']).allowed).toBe(false);
  });

  test('only the web is a host rule`s to admit: a browser page, a bucket and a disguised script are not', () => {
    for (const url of [
      'chrome://version',
      'devtools://devtools/bundled/x.html',
      'chrome-extension://abc/page.html',
      'file:///etc/passwd',
      'ftp://ok.test/',
      's3://ok.test/key',
      'java\nscript://ok.test/%0aalert(1)',
      ' javascript://ok.test/%0aalert(1)',
      'java\tscript:alert(1)',
    ]) {
      expect(hostDecision(url, [ANY_HOST, 'ok.test'])).toEqual({ allowed: false, host: '' });
    }
    for (const scheme of ['http', 'https', 'ws', 'wss', 'HTTPS']) {
      expect(hostDecision(`${scheme}://ok.test/`, ['ok.test'])).toEqual({
        allowed: true,
        host: 'ok.test',
      });
    }
  });

  test('javascript://<an allow-listed host>/%0a<code> is refused too — the authority is a comment', () => {
    // Deleting `javascript:` from the hostless set is not the fix on its own: `javascript:` is not
    // a special scheme, so `//api.test` really does parse as an authority, `hostMatches` really
    // does match it, and the payload after the newline runs in the CURRENT page's origin. The
    // scheme is refused by name for this shape, not by having no host.
    expect(hostDecision('javascript://api.test/%0afetch("/admin")', ['api.test'])).toEqual({
      allowed: false,
      host: '',
    });
  });
});

describe('unit · a wildcard never admits an address inside the network', () => {
  // `*` is "any SITE", and the header of this module names the request it exists to stop: an
  // injected `<img src="http://169.254.169.254/…">`. A name-only match let `['*']` through to it.
  test.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:9229/json',
    'http://10.0.0.5/',
    'http://192.168.1.1/',
    'http://[::1]:5432/',
    'http://2130706433/',
    'http://0x7f.1/',
  ])(`%s is refused under ${ANY_HOST}`, (url) => {
    expect(hostDecision(url, [ANY_HOST]).allowed).toBe(false);
  });

  test('a public address literal and every hostname still pass the wildcard', () => {
    expect(hostDecision('http://93.184.216.34/', [ANY_HOST]).allowed).toBe(true);
    expect(hostDecision('https://shop.example/', [ANY_HOST]).allowed).toBe(true);
    expect(hostDecision('https://notlocalhost.example/', [ANY_HOST]).allowed).toBe(true);
    expect(hostDecision('https://localhost.example/', ['*.example']).allowed).toBe(true);
  });

  // `localhost` is a NAME that is loopback by definition (RFC 6761 §6.3), and Chrome ≥ 72 sends
  // it, `*.localhost` and loopback literals straight past `--proxy-server` — so under `['*']` a
  // page reached the worker's own loopback services even with an egress proxy, where the DNS screen
  // stands down. A wildcard never admits one; naming it exactly is the opt-out.
  test.each([
    ['http://localhost:9229/json', ANY_HOST],
    ['http://LOCALHOST:5432/', ANY_HOST],
    ['http://localhost.:6379/', ANY_HOST],
    ['http://admin.localhost/', ANY_HOST],
    ['http://a.b.localhost./', ANY_HOST],
    ['http://admin.localhost/', '*.localhost'],
  ])('%s is refused under %s', (url, rule) => {
    expect(hostDecision(url, [rule]).allowed).toBe(false);
  });

  test('an exact localhost rule still admits it', () => {
    expect(hostDecision('http://localhost:3000/', ['localhost']).allowed).toBe(true);
    expect(hostDecision('http://app.localhost:3000/', [ANY_HOST, 'app.localhost']).allowed).toBe(
      true,
    );
  });

  test('the opt-out is NAMING the address — an exact rule, visible in review', () => {
    expect(hostDecision('http://127.0.0.1:3000/', [ANY_HOST, '127.0.0.1'])).toEqual({
      allowed: true,
      host: '127.0.0.1',
    });
    expect(hostDecision('http://[::1]:3000/', ['[::1]']).allowed).toBe(true);
    expect(hostDecision('http://10.0.0.5/', ['10.0.0.5']).allowed).toBe(true);
    expect(hostDecision('http://10.0.0.6/', [ANY_HOST, '10.0.0.5']).allowed).toBe(false);
  });
});
