import { describe, expect, test } from 'bun:test';
import { parseRobots, robotsAllows, robotsGate } from './robots';

const FILE = `
# a comment
User-agent: *
Disallow: /private
Allow: /private/public
Disallow: /*.pdf$

User-agent: ultimate-scraper
Disallow: /nope
`;

const codeOf = async (promise: Promise<unknown>): Promise<string | undefined> => {
  try {
    await promise;
    return undefined;
  } catch (thrown) {
    return (thrown as { code?: string }).code;
  }
};

describe('unit · robots.txt', () => {
  test('a group naming this agent REPLACES the wildcard group', () => {
    const mine = parseRobots(FILE, 'ultimate-scraper');
    expect(mine.rules).toEqual([{ allow: false, path: '/nope' }]);
    expect(robotsAllows(mine, '/private')).toBe(true);
  });

  test('the wildcard group applies when the file names no group for this agent', () => {
    const other = parseRobots(FILE, 'somebody-else');
    expect(robotsAllows(other, '/private')).toBe(false);
  });

  test('the longest match wins, so an explicit Allow beats a broader Disallow', () => {
    const rules = parseRobots(FILE, 'somebody-else');
    expect(robotsAllows(rules, '/private/public/page')).toBe(true);
    expect(robotsAllows(rules, '/private/secret')).toBe(false);
  });

  test('the two wildcards robots.txt defines, and only those', () => {
    const rules = parseRobots(FILE, 'somebody-else');
    expect(robotsAllows(rules, '/reports/2026.pdf')).toBe(false);
    expect(robotsAllows(rules, '/reports/2026.pdf?download=1')).toBe(true);
  });

  test('an empty Disallow means "everything is allowed", never "the empty path"', () => {
    const rules = parseRobots('User-agent: *\nDisallow:', 'anyone');
    expect(rules.rules).toEqual([]);
    expect(robotsAllows(rules, '/anything')).toBe(true);
  });
});

describe('unit · the gate', () => {
  test('obeying refuses a disallowed path with a code and a written-reason fix', async () => {
    const gate = robotsGate({
      policy: 'obey',
      fetchText: () => Promise.resolve('User-agent: *\nDisallow: /private'),
    });
    expect(await codeOf(gate.assertAllowed('https://example.test/private/x'))).toBe(
      'X_SCRAPE_ROBOTS_DISALLOWED',
    );
    expect(await codeOf(gate.assertAllowed('https://example.test/public'))).toBeUndefined();
  });

  test('one fetch per origin, whatever the run navigates', async () => {
    let fetches = 0;
    const gate = robotsGate({
      policy: 'obey',
      fetchText: () => {
        fetches += 1;
        return Promise.resolve('User-agent: *\nDisallow: /private');
      },
    });
    await gate.assertAllowed('https://example.test/a');
    await gate.assertAllowed('https://example.test/b');
    await gate.assertAllowed('https://other.test/c');
    expect(fetches).toBe(2);
  });

  test('a missing robots.txt allows — no file means no restrictions', async () => {
    const gate = robotsGate({ policy: 'obey', fetchText: () => Promise.resolve(undefined) });
    expect(await codeOf(gate.assertAllowed('https://example.test/private'))).toBeUndefined();
  });

  test('an unreachable robots.txt refuses — RFC 9309 §2.3.1.4 is complete disallow', async () => {
    const gate = robotsGate({
      policy: 'obey',
      fetchText: () => Promise.reject(new TypeError('unreachable')),
    });
    expect(await codeOf(gate.assertAllowed('https://example.test/public'))).toBe(
      'X_SCRAPE_ROBOTS_DISALLOWED',
    );
  });

  test('ignoring requires a written reason, and the gate carries it', async () => {
    const gate = robotsGate({ policy: { ignore: 'the user is scraping their own account' } });
    expect(gate.ignoredBecause).toBe('the user is scraping their own account');
    expect(await codeOf(gate.assertAllowed('https://example.test/private'))).toBeUndefined();
  });
});

describe('unit · a hostile robots.txt cannot stall the worker', () => {
  // The shape the walk replaced, kept as the ORACLE: the semantics were right and only the cost
  // was wrong, so the new matcher has to agree with it everywhere it was cheap enough to ask.
  const byRegex = (pattern: string, path: string): boolean => {
    const anchored = pattern.endsWith('$');
    const body = anchored ? pattern.slice(0, -1) : pattern;
    const source = body
      .split('*')
      .map((literal) => literal.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    return new RegExp(`^${source}${anchored ? '$' : ''}`).test(path);
  };

  const PATTERNS = [
    '/private',
    '/private/',
    '/*.pdf$',
    '/*.pdf',
    '/a*b*c',
    '/a*b*c$',
    '*',
    '$',
    '/x$',
    '/re.ports+/(1)',
    '/f*',
    '/*',
    '/**/deep',
  ];
  const PATHS = [
    '/',
    '/private',
    '/private/public/page',
    '/reports/2026.pdf',
    '/reports/2026.pdf?download=1',
    '/abc',
    '/aXbYc',
    '/aXbYcZ',
    '/x',
    '/xy',
    '/re.ports+/(1)',
    '/f',
    '',
    '/a/b/deep',
  ];

  test('the walk answers exactly what the compiled pattern answered', () => {
    for (const pattern of PATTERNS) {
      for (const path of PATHS) {
        const rules = { rules: [{ allow: false, path: pattern }] };
        // `robotsAllows` inverts a match into a verdict, so a disagreement shows up as a flipped
        // boolean rather than as a silent near-miss.
        expect([pattern, path, robotsAllows(rules, path)]).toEqual([
          pattern,
          path,
          !byRegex(pattern, path),
        ]);
      }
    }
  });

  test('a wildcard-dense rule matches in linear time, not by backtracking', () => {
    // Remote text: robots.txt comes from the site being scraped. 24 wildcards against a
    // non-matching path is minutes of backtracking for a regex built by splitting on `*`.
    const rules = { rules: [{ allow: false, path: `/${'a*'.repeat(24)}b` }] };
    const started = performance.now();
    expect(robotsAllows(rules, `/${'a'.repeat(60)}`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe('unit · robots rules compare percent-encoded paths (RFC 9309 §2.2.2)', () => {
  // A URL's pathname arrives percent-encoded (`/caf%C3%A9`); a rule is written as the site's
  // author typed it (`/café`). Compared raw, a non-ASCII Disallow never matched and was fetched.
  test('a UTF-8 Disallow path refuses the encoded URL path', () => {
    const rules = parseRobots('User-agent: *\nDisallow: /café\n', 'x');
    expect(robotsAllows(rules, '/caf%C3%A9/menu')).toBe(false);
    expect(robotsAllows(rules, '/cafe/menu')).toBe(true);
  });

  test('a percent-escape matches whatever hex case either side spells it in', () => {
    expect(robotsAllows(parseRobots('User-agent: *\nDisallow: /a%2fb\n', 'x'), '/a%2Fb')).toBe(
      false,
    );
    expect(robotsAllows(parseRobots('User-agent: *\nDisallow: /a%2Fb\n', 'x'), '/a%2fb')).toBe(
      false,
    );
  });

  test('a query in a rule stays a query: `?` is not encoded away', () => {
    const rules = parseRobots('User-agent: *\nDisallow: /search?q=\n', 'x');
    expect(robotsAllows(rules, '/search?q=books')).toBe(false);
    expect(robotsAllows(rules, '/search')).toBe(true);
  });
});

describe('unit · RFC 9309, by its own examples', () => {
  const allowed = (text: string, path: string, agent = 'mybot'): boolean =>
    robotsAllows(parseRobots(text, agent), path);

  test('§2.2: a line ends at CR, LF or CRLF', () => {
    for (const end of ['\r', '\n', '\r\n']) {
      const file = ['User-agent: *', 'Disallow: /private', ''].join(end);
      expect(allowed(file, '/private')).toBe(false);
      expect(allowed(file, '/public')).toBe(true);
    }
  });

  test.each([
    ['/foo/bar?baz=quz', '/foo/bar?baz=quz'],
    ['/foo/bar?baz=https://foo.bar', '/foo/bar?baz=https%3A%2F%2Ffoo.bar'],
    ['/foo/bar?baz=https%3a%2f%2ffoo.bar', '/foo/bar?baz=https://foo.bar'],
    ['/foo/bar/\u30c4', '/foo/bar/%E3%83%84'],
    ['/foo/bar/%E3%83%84', '/foo/bar/%E3%83%84'],
    ['/foo/bar/%62%61%7A', '/foo/bar/baz'],
    ['/foo/bar/baz', '/foo/bar/%62%61%7a'],
  ])('§2.2.2: Disallow: %s refuses %s', (rule, path) => {
    expect(allowed(`User-agent: *\nDisallow: ${rule}`, path)).toBe(false);
  });

  test('§2.2.2: an encoded RESERVED character in a path is not the character', () => {
    expect(allowed('User-agent: *\nDisallow: /a/b', '/a%2Fb')).toBe(true);
    expect(allowed('User-agent: *\nDisallow: /a%2Ab', '/axxb')).toBe(true);
  });

  test('§5.1: a group with no rules is a group, so the wildcard one does not apply', () => {
    const file =
      'User-agent: *\nDisallow: /\n\nUser-agent: barbot\nDisallow: /x\n\nUser-agent: quxbot\n';
    expect(allowed(file, '/page', 'quxbot')).toBe(true);
    expect(allowed(file, '/page', 'barbot')).toBe(true);
    expect(allowed(file, '/page', 'other')).toBe(false);
  });

  test('§2.2.2: /robots.txt itself is always allowed', () => {
    expect(allowed('User-agent: *\nDisallow: /', '/robots.txt')).toBe(true);
    expect(allowed('User-agent: *\nDisallow: /', '/robots.txt.bak')).toBe(false);
  });
});
