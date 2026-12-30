// The rules as Chrome reads them; that Chrome obeys them is `real-chrome.e2e.test.ts`.

import { describe, expect, test } from 'bun:test';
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
    expect(any).toContain('MAP localhost ~NOTFOUND');
    expect(any).toContain('MAP 169.254.169.254 ~NOTFOUND');
    expect(any).not.toContain('MAP * ');
    expect(hostResolverRules(['*', 'localhost'])).not.toContain('MAP localhost ');
  });

  test('a rule that would start another rule is left out, so it opens nothing', () => {
    expect(hostResolverRules(['a.example, EXCLUDE *'])).toBe('MAP * ~NOTFOUND');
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
