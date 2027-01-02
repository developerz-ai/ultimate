// The rules as Chrome reads them; that Chrome obeys them is `real-chrome.e2e.test.ts`.

import { describe, expect, test } from 'bun:test';
import { hostDecision } from '@ultimat3/core';
import { hostResolverRules } from './host-resolver-rules';
import { launchArgs } from './launch-args';

describe('unit · the host list as resolver rules', () => {
  test('a list of hosts resolves those and nothing else', () => {
    expect(hostResolverRules(['shop.example', '*.cdn.example', '[::1]'])).toBe(
      'MAP * ~NOTFOUND, EXCLUDE shop.example, EXCLUDE *.cdn.example, EXCLUDE ::1',
    );
  });

  test("'*' still never finds this machine or the metadata address, unless named beside it", () => {
    const any = hostResolverRules(['*']);
    for (const name of ['localhost', '*.localhost', 'localhost.', '*.localhost.']) {
      expect(any).toContain(`MAP ${name} ~NOTFOUND`);
    }
    expect(any).toContain('MAP 169.254.169.254 ~NOTFOUND');
    expect(any).not.toContain('MAP * ');
    const named = hostResolverRules(['*', 'localhost']);
    expect(named).not.toContain('MAP localhost ');
    expect(named).toContain('MAP localhost. ');
  });

  test('one name of this machine, listed beside it, is found, and the rest are not', () => {
    const rules = ['*', 'app.localhost', 'shop.test'];
    expect(hostDecision('http://app.localhost/', rules).allowed).toBe(true);
    expect(hostResolverRules(rules)).toBe(`${hostResolverRules(['*'])}, EXCLUDE app.localhost`);
  });

  test('a rule that would start another rule is left out, so it opens nothing', () => {
    expect(hostResolverRules(['a.example, EXCLUDE *'])).toBe('MAP * ~NOTFOUND');
  });

  test.each([
    ['an asterisk inside a name', 'shop*.test', 'http://shopevil.test/'],
    ['the any-host rule with a space around it', ' * ', 'http://shop.test/'],
    ['a second one', '*.sh*p.test', 'http://a.shoop.test/'],
    ['one with no dot behind it', '*shop.test', 'http://evilshop.test/'],
    ['any name of this machine', '*.localhost', 'http://x.localhost/'],
    ['the end of an address', '*.0.0.1', 'http://127.0.0.1/'],
    ['an address with no brackets', '::1', 'http://[::1]/'],
  ])('%s is no rule to Chrome either, alone or beside `*`', (_what, rule, url) => {
    expect(hostDecision(url, [rule]).allowed).toBe(false);
    expect(hostResolverRules([rule])).toBe('MAP * ~NOTFOUND');
    expect(hostResolverRules(['*', rule])).toBe(hostResolverRules(['*']));
  });

  test('a map of the caller is kept: Chrome reads one switch, and theirs names the test server', () => {
    const args = ['--host-resolver-rules=MAP *.test 127.0.0.1'];
    expect(launchArgs(args, undefined, ['shop.test'])).toEqual(args);
    expect(launchArgs(['--host-rules=MAP a b'], undefined, ['a'])).toEqual([
      '--host-rules=MAP a b',
    ]);
  });

  test('through an exit there are none: the exit resolves, and its own name has to be found', () => {
    expect(launchArgs(undefined, 'http://exit.test:1', ['shop.test']).join(' ')).not.toContain(
      'host-resolver-rules',
    );
  });
});
