// The registry audit over a tree stamped at an older major (wiki/Stability.md): the checkout is the
// thing to change, so no fix line ever moves `latest` back to it. The current tree is audited
// against `latest`, a prerelease against `next`. Split from `registry-audit.test.ts`.

import { describe, expect, test } from 'bun:test';
import { ONLY_LATEST_MAJOR } from './lib/release-preflight';
import {
  auditRegistry,
  packumentUrl,
  type RegistryFetch,
  registryFindings,
} from './registry-audit';

const attested = {
  dist: { attestations: { url: 'https://x/att' } },
  _npmUser: { name: 'GitHub Actions' },
};

const serve =
  (tags: Record<string, string>, versions: Record<string, unknown>): RegistryFetch =>
  (url) =>
    Promise.resolve(
      url === packumentUrl('@ultimat3/core')
        ? new Response(JSON.stringify({ 'dist-tags': tags, versions }))
        : new Response('{}', { status: 404 }),
    );

const audit = async (version: string, fetcher: RegistryFetch) =>
  registryFindings(await auditRegistry([{ name: '@ultimat3/core', version }], fetcher));

describe('unit · registry-audit · a tree on an older major', () => {
  const published = { '29.4.1': attested, '30.2.0': attested };

  test('is told to switch to main, never to move a tag', async () => {
    const [finding, ...rest] = await audit('29.4.1', serve({ latest: '30.2.0' }, published));
    expect(rest).toEqual([]);
    expect(finding?.code).toBe('X_REGISTRY_LATEST_DRIFT');
    expect(finding?.cause).toContain(ONLY_LATEST_MAJOR);
    expect(finding?.fix).toStartWith('git switch main && git pull --ff-only');
    expect(finding?.fix).not.toContain('dist-tag add');
  });

  test('whatever npm holds of its version: missing and unattested are told the same', async () => {
    const plain = { dist: {}, _npmUser: { name: 'somebody' } };
    for (const versions of [{ '30.2.0': attested }, { ...published, '29.4.1': plain }]) {
      const [finding, ...rest] = await audit('29.4.1', serve({ latest: '30.2.0' }, versions));
      expect(rest).toEqual([]);
      expect(finding?.code).toBe('X_REGISTRY_LATEST_DRIFT');
      expect(finding?.fix).toStartWith('git switch main && git pull --ff-only');
      expect(finding?.fix).not.toContain('npm publish');
      expect(finding?.fix).not.toContain('release.ts');
    }
  });

  test('a maint tag an old release left on npm changes nothing: no reader asks for one', async () => {
    const tags = { latest: '30.2.0', 'maint-29': '29.4.1' };
    const [finding] = await audit('29.4.1', serve(tags, published));
    expect(finding?.fix).toStartWith('git switch main');
  });

  test('a prerelease of an older major too: next is the coming major, and never moves back', async () => {
    const [finding] = await audit(
      '29.5.0-next.1',
      serve({ latest: '30.2.0' }, { ...published, '29.5.0-next.1': attested }),
    );
    expect(finding?.fix).toStartWith('git switch main');
  });

  test('the same major behind latest pulls first: moving the tag back is a person’s call', async () => {
    const [finding] = await audit(
      '30.1.0',
      serve({ latest: '30.2.0' }, { '30.1.0': attested, '30.2.0': attested }),
    );
    // What runs is the pull and the audit again; moving the tag is in the comment alone.
    const [command, comment] = (finding?.fix ?? '').split('   # ');
    expect(command).toBe(
      'git switch main && git pull --ff-only && bun run scripts/registry-audit.ts --json',
    );
    expect(comment).toEndWith('npm dist-tag add @ultimat3/core@30.1.0 latest');
  });
});

describe('unit · registry-audit · the tree that is released from', () => {
  test('asks about latest alone: an older major gets no fix to audit', async () => {
    const fetcher = serve({ latest: '30.2.0' }, { '29.4.1': { dist: {} }, '30.2.0': attested });
    expect(await audit('30.2.0', fetcher)).toEqual([]);
  });

  test('a prerelease is audited against next, and latest is not its business', async () => {
    const versions = { '31.0.0-next.1': attested, '30.2.0': attested };
    const served = serve({ latest: '30.2.0', next: '31.0.0-next.1' }, versions);
    expect(await audit('31.0.0-next.1', served)).toEqual([]);
    const [finding] = await audit('31.0.0-next.1', serve({ latest: '30.2.0' }, versions));
    expect(finding?.fix).toStartWith('npm dist-tag add @ultimat3/core@31.0.0-next.1 next ');
  });
});
