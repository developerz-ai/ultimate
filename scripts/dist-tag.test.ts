// Which npm dist-tag a release publishes under (wiki/Stability.md): the latest major's release is
// `latest`, a prerelease is `next`, and a version of an older major is refused, never published. The
// registry is a fixture, so the refusal is proven against the answer npm gives. `maint-<major>` is
// what the audit of an older tree reads (`registry-audit-maint.test.ts`), never a publish's tag.

import { describe, expect, test } from 'bun:test';
import { distTagFor, distTagResult, servingTag } from './dist-tag';
import { ONLY_LATEST_MAJOR } from './lib/release-preflight';
import { packumentUrl, type RegistryFetch } from './registry-audit';

const registry =
  (latest: string | undefined, status = 200): RegistryFetch =>
  (url) =>
    Promise.resolve(
      url === packumentUrl('@ultimat3/core')
        ? new Response(JSON.stringify({ 'dist-tags': latest === undefined ? {} : { latest } }), {
            status,
          })
        : new Response('{}', { status: 404 }),
    );

describe('unit · dist-tag · the tag a version publishes under', () => {
  test('the current major, or a newer one, is latest', () => {
    expect(servingTag('30.1.0', '30.0.0')).toBe('latest');
    expect(servingTag('31.0.0', '30.4.2')).toBe('latest');
    expect(servingTag('30.0.0', undefined)).toBe('latest');
  });

  test('a tree on an older major is named by maint-<major>, never latest', () => {
    expect(servingTag('29.4.1', '30.2.0')).toBe('maint-29');
  });

  test('a version of an older major is refused by name: no tag to publish under, not maint either', () => {
    // A prerelease of one too: `next` is the coming major's, and this would move it backwards.
    for (const version of ['29.4.1', '29.99.0', '9.0.0', '29.5.0-next.1']) {
      const read = distTagFor(version, '30.2.0');
      if (!('finding' in read))
        return expect.unreachable(`${version} would publish as ${read.tag}`);
      expect(read.finding.code).toBe('X_RELEASE_VERSION_INVALID');
      expect(read.finding.cause).toContain(ONLY_LATEST_MAJOR);
      expect(read.finding.fix).toStartWith('git switch main && ');
    }
  });

  test('a prerelease is next', () => {
    expect(servingTag('31.0.0-next.3', '30.2.0')).toBe('next');
  });

  test('an older release of the current major is refused, not published over latest', () => {
    const read = distTagFor('30.1.1', '30.2.0');
    expect('finding' in read && read.finding.code).toBe('X_RELEASE_VERSION_INVALID');
  });
});

describe('unit · dist-tag · read against the registry', () => {
  // release.yml reads `.data.tag` and stops on none, so a refusal that still named a tag would publish.
  test("an older major's version is refused against the registry, and the answer names no tag", async () => {
    const result = await distTagResult('29.4.1', registry('30.2.0'));
    expect(result.ok).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.findings?.map((finding) => finding.code)).toEqual(['X_RELEASE_VERSION_INVALID']);
  });

  test('the first publish of a package npm does not hold yet is latest', async () => {
    const result = await distTagResult('30.0.0', registry(undefined, 404));
    expect(result.data).toEqual({ version: '30.0.0', tag: 'latest' });
  });

  test('a registry that does not answer refuses: a wrong guess moves latest for good', async () => {
    const result = await distTagResult('29.4.1', registry('30.2.0', 503));
    expect(result.ok).toBe(false);
    expect(result.findings?.map((finding) => finding.code)).toEqual(['X_REGISTRY_UNREACHABLE']);
  });

  test('an older release of the current major is refused by name, against the registry', async () => {
    const result = await distTagResult('30.1.1', registry('30.2.0'));
    expect(result.ok).toBe(false);
    expect(result.findings?.map((finding) => finding.code)).toEqual(['X_RELEASE_VERSION_INVALID']);
  });
});
