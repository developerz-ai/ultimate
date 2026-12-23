import { describe, expect, test } from 'bun:test';
import type { Advisory, Declaration, PackageFacts, World } from './advisory-floors';
import { floorCommand, floorsSentence, lockFloorsOf } from './advisory-floors-lock';

const worldOf = (
  facts: Readonly<Record<string, PackageFacts>>,
  advisories: Readonly<Record<string, readonly Advisory[]>>,
): World => ({ facts: (name) => facts[name], advisories: (name) => advisories[name] ?? [] });

const versions = (...list: readonly string[]): PackageFacts => ({
  versions: list,
  dependencies: {},
});

const kit: Declaration = {
  manifest: 'packages/cli/package.json',
  field: 'dependencies',
  name: 'kit',
  range: '^1.0.0',
};
const kitFacts: PackageFacts = {
  versions: ['1.0.0', '1.1.0', '2.0.0'],
  dependencies: {
    '1.0.0': { inner: '^3.0.0', deep: '^1.0.0' },
    '1.1.0': { inner: '^3.0.0', deep: '^1.0.0' },
    '2.0.0': { inner: '^4.0.0', deep: '^1.0.0' },
  },
};
const exposed = (name: string) => ({ advisory: 'GHSA-a', package: name, via: 'kit' });

describe('lockFloorsOf', () => {
  test('an override skips a later line that is advised too, and lands on the first clean one', () => {
    const world = worldOf(
      { kit: kitFacts, inner: versions('3.0.0', '3.9.0', '4.0.0', '4.1.0', '5.0.0') },
      { inner: [{ id: 'GHSA-a', vulnerable: '<4.0.0 || >=4.1.0 <5.0.0' }] },
    );
    // `^4.0.0` would admit 4.1.0, which the advisory names: a floor is judged by what it lets in.
    expect(lockFloorsOf(kit, [exposed('inner')], world)).toEqual([
      { kind: 'override', name: 'inner', under: 'kit', to: '^5.0.0' },
    ]);
  });

  test('a newest release that is itself the advised one is held back, exactly', () => {
    const world = worldOf(
      { kit: kitFacts, inner: versions('3.0.0', '3.1.0', '3.1.1') },
      { inner: [{ id: 'GHSA-a', vulnerable: '=3.1.1' }] },
    );
    const floors = lockFloorsOf(kit, [exposed('inner')], world);
    expect(floors).toEqual([{ kind: 'override', name: 'inner', under: 'kit', to: '3.1.0' }]);
    // `bun update inner` would install 3.1.1, the hijacked one.
    expect(floorCommand(floors)).toBe(
      "bun pm pkg set 'overrides[kit][inner]=3.1.0' && bun install",
    );
    expect(floorsSentence(floors)).toBe('inner: 3.1.0 is the last release no advisory names');
  });

  test('one line floors both kinds, the overrides first: the update then runs on that tree', () => {
    const world = worldOf(
      { kit: kitFacts, inner: versions('3.0.0', '4.0.0'), deep: versions('1.0.0', '1.0.1') },
      {
        inner: [{ id: 'GHSA-a', vulnerable: '<4.0.0' }],
        deep: [{ id: 'GHSA-b', vulnerable: '<1.0.1' }],
      },
    );
    expect(floorCommand(lockFloorsOf(kit, [exposed('deep'), exposed('inner')], world))).toBe(
      "bun pm pkg set 'overrides[kit][inner]=^4.0.0' && bun install && bun update deep",
    );
  });
});
