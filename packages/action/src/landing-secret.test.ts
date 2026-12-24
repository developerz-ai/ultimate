// Which landings a form's record may hold. What is not seen here rests in clear for a day.

import { describe, expect, test } from 'bun:test';
import { holdsSecret } from './landing-secret';

const nested = (value: string, times: number): string =>
  times === 0 ? value : nested(encodeURIComponent(value), times - 1);

describe('an address that opens something by itself', () => {
  test.each([
    '/reset?token=abc',
    '/reset?a=1&reset_token=abc',
    '/reset?%74oken=abc',
    '/welcome#access_token=abc',
    '/post#comments',
    '/files/a.pdf?x-exp=9&x-sig=abc',
    '/files/a.pdf?X-Amz-Signature=abc',
    '/cdn/a.png?sig=abc',
    `/login?next=${nested('/reset?token=abc', 1)}`,
    `/login?next=${nested(`/go?to=${nested('/reset?token=abc', 1)}`, 1)}`,
    `/login?next=${nested('/welcome#done', 1)}`,
    `/login?q=100%&next=${nested('/reset?token=abc', 1)}`,
    '/login?state=token=abc',
    '/x?token[]=abc',
    '/x?token%5B0%5D=abc',
    '/x?user[token]=abc',
    '/x?user%5Btoken%5D%5B%5D=abc',
    `/login?next=${nested('/a', 40)}`,
  ])('%s is not kept', (address) => {
    expect(holdsSecret(address)).toBe(true);
  });

  test.each([
    '/done/42',
    '/posts?page=2&sort=new',
    '/posts?tag=token',
    '/posts?tags[]=token&filter[state]=open',
    '/search?q=100%',
    '/search?q=what+is+a+signature',
    `/login?next=${nested('/posts?page=2', 1)}`,
    `/login?next=${nested('/posts?page=2', 3)}`,
  ])('%s is', (address) => {
    expect(holdsSecret(address)).toBe(false);
  });

  test('stated: a secret in a path, or under an innocent name, is not seen', () => {
    expect(holdsSecret('/reset/abc')).toBe(false);
    expect(holdsSecret('/invite?code=abc')).toBe(false);
  });

  test('a long address costs one pass a layer', () => {
    const started = performance.now();
    expect(holdsSecret(`/a?q=${'x'.repeat(400_000)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
