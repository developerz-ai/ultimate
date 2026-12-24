import { describe, expect, test } from 'bun:test';
import { overrideCommand, resolvedUnder, resolvedVersions } from './advisory-lock';

/** `bun.lock`'s `packages` block, reduced to what is read: each path's resolved head. */
const lock = (heads: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(heads).map(([key, head]) => [key, [head, '', {}, 'sha512-x']]));

const PLUGIN = '@solidjs/babel-plugin';

describe('unit · resolvedVersions', () => {
  test('reads every copy once, and never a package that only ends in the same name', () => {
    const packages = lock({
      semver: 'semver@6.3.1',
      'node-gyp/semver': 'semver@7.5.0',
      'sharp/semver': 'semver@7.5.0',
      '@acme/semver': '@acme/semver@1.0.0',
    });
    expect(resolvedVersions(packages, 'semver')).toEqual(['6.3.1', '7.5.0']);
  });

  test('a git or tarball head is no release, so it is not a version to compare', () => {
    const packages = lock({ immutable: 'immutable@github:immutable-js/immutable-js#4b0c3d1' });
    expect(resolvedVersions(packages, 'immutable')).toEqual([]);
  });
});

describe('unit · resolvedUnder, the copy one dependent loads', () => {
  test('a nested copy wins over the hoisted one', () => {
    const packages = lock({
      [PLUGIN]: `${PLUGIN}@2.0.4`,
      parse5: 'parse5@7.3.0',
      [`${PLUGIN}/parse5`]: 'parse5@8.1.1',
    });
    expect(resolvedUnder(packages, PLUGIN, 'parse5')).toEqual(['8.1.1']);
  });

  test('a nested dependent reads its nearest parent before the root, scope kept whole', () => {
    const packages = lock({
      parse5: 'parse5@7.3.0',
      '@ultimat3/cli/parse5': 'parse5@8.0.1',
      [`@ultimat3/cli/${PLUGIN}`]: `${PLUGIN}@2.0.4`,
    });
    expect(resolvedUnder(packages, PLUGIN, 'parse5')).toEqual(['8.0.1']);
  });

  test('without the dependent there is no copy it loads, whatever the root holds', () => {
    expect(resolvedUnder(lock({ parse5: 'parse5@7.3.0' }), PLUGIN, 'parse5')).toEqual([]);
  });
});

describe('unit · overrideCommand', () => {
  test('is one shell line: the bracketed path quoted, then the install that re-resolves', () => {
    expect(overrideCommand([{ name: 'parse5', under: PLUGIN, to: '^8.1.1' }])).toBe(
      "bun pm pkg set 'overrides[@solidjs/babel-plugin][parse5]=^8.1.1' && bun install",
    );
    expect(overrideCommand([{ name: 'left-pad', to: '1.3.0' }])).toBe(
      "bun pm pkg set 'overrides[left-pad]=1.3.0' && bun install",
    );
  });
});
