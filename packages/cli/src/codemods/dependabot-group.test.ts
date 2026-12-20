// The dependabot-group codemod: a hand-written dependabot.yml whose bun update lets Dependabot bump
// one @ultimat3/* package alone gets the scaffold's group, first in groups:, nothing else moved;
// a file that already groups them, or that it cannot edit mechanically, stays as the app left it.

import { describe, expect, test } from 'bun:test';
import { DEPENDABOT_PATH, dependabot } from '../templates/github/dependabot.yml';
import { memoryCodemodApp } from './codemod';
import { codemod } from './dependabot-group';
import { yamlMapping } from './yaml-mapping';

const WITH_GROUPS = `version: 2
updates:
  - package-ecosystem: bun
    directory: /
    schedule:
      interval: weekly
    groups:
      # everything, small
      dependencies:
        patterns: ['*']
        update-types: [minor, patch]

  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
`;

const WITH_GROUPS_AFTER = `version: 2
updates:
  - package-ecosystem: bun
    directory: /
    schedule:
      interval: weekly
    groups:
      # Released in lockstep, so upgraded in lockstep: one PR, every update type. A major is
      # \`x upgrade\`'s job — the PR says it is due; run \`bunx x upgrade\` on its branch.
      ultimate:
        patterns: ['@ultimat3/*', 'create-ultimate']
      # everything, small
      dependencies:
        patterns: ['*']
        update-types: [minor, patch]

  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
`;

const NO_GROUPS = `version: 2
updates:
  - package-ecosystem: "npm"
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 5

  # images
  - package-ecosystem: docker
    directory: /docker
`;

const NO_GROUPS_AFTER = `version: 2
updates:
  - package-ecosystem: "npm"
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 5
    groups:
      # Released in lockstep, so upgraded in lockstep: one PR, every update type. A major is
      # \`x upgrade\`'s job — the PR says it is due; run \`bunx x upgrade\` on its branch.
      ultimate:
        patterns: ['@ultimat3/*', 'create-ultimate']

  # images
  - package-ecosystem: docker
    directory: /docker
`;

const app = (source: string) => memoryCodemodApp({ [DEPENDABOT_PATH]: source });

const groupOf = (source: string, name: string): unknown => {
  const updates = yamlMapping(source)?.['updates'];
  const bun = (Array.isArray(updates) ? updates : [])[0] as { groups?: Record<string, unknown> };
  return bun.groups?.[name];
};

describe('unit · codemod dependabot-group', () => {
  test('a bun update with groups gets the group first, and the run is idempotent', async () => {
    const one = app(WITH_GROUPS);
    expect(await codemod.run(one)).toEqual({ changed: [DEPENDABOT_PATH], skipped: [] });
    expect(one.files[DEPENDABOT_PATH]).toBe(WITH_GROUPS_AFTER);
    expect(await codemod.run(one)).toEqual({ changed: [], skipped: [] });
  });

  test("the group added is the scaffold's own, read off the template", async () => {
    const one = app(WITH_GROUPS);
    await codemod.run(one);
    expect(groupOf(String(one.files[DEPENDABOT_PATH]), 'ultimate')).toEqual(
      groupOf(dependabot(), 'ultimate'),
    );
  });

  test('an npm update with no groups gets groups: at its end, before the next item', async () => {
    const one = app(NO_GROUPS);
    expect((await codemod.run(one)).changed).toEqual([DEPENDABOT_PATH]);
    expect(one.files[DEPENDABOT_PATH]).toBe(NO_GROUPS_AFTER);
  });

  test("a Windows checkout's CRLF and BOM are kept", async () => {
    const one = app(`\uFEFF${WITH_GROUPS.replaceAll('\n', '\r\n')}`);
    await codemod.run(one);
    expect(one.files[DEPENDABOT_PATH]).toBe(`\uFEFF${WITH_GROUPS_AFTER.replaceAll('\n', '\r\n')}`);
  });

  test('already grouped, under any name, or nothing to group: no change', async () => {
    const own = WITH_GROUPS.replace("patterns: ['*']", "patterns: ['@ultimat3/*', '*']").replace(
      '        update-types: [minor, patch]\n',
      '',
    );
    const files: readonly Record<string, string>[] = [
      { [DEPENDABOT_PATH]: dependabot() },
      { [DEPENDABOT_PATH]: own },
      {
        [DEPENDABOT_PATH]:
          'version: 2\nupdates:\n  - package-ecosystem: docker\n    directory: /\n',
      },
      {},
    ];
    for (const one of files) {
      const before = { ...one };
      const memory = memoryCodemodApp({ ...one });
      expect(await codemod.run(memory)).toEqual({ changed: [], skipped: [] });
      expect(memory.files).toEqual(before);
    }
  });

  test('each file it cannot edit mechanically is reported with its reason, and left alone', async () => {
    const cases: readonly [string, string, RegExp][] = [
      ['not a mapping', '- a\n- b\n', /does not parse as a YAML mapping/],
      [
        'ultimate taken',
        WITH_GROUPS.replace('dependencies:', 'ultimate:'),
        /a group named ultimate already exists/,
      ],
      [
        'flow-style item',
        'version: 2\nupdates:\n  - { package-ecosystem: bun, directory: / }\n',
        /not spelled - package-ecosystem: bun on one line/,
      ],
      [
        'flow-style groups',
        WITH_GROUPS.replace(
          "      # everything, small\n      dependencies:\n        patterns: ['*']\n        update-types: [minor, patch]\n",
          "      { dependencies: { patterns: ['*'] } }\n",
        ),
        /without changing anything else/,
      ],
    ];
    for (const [label, source, reason] of cases) {
      const one = app(source);
      const result = await codemod.run(one);
      expect(result.changed, label).toEqual([]);
      expect(result.skipped.map((skip) => skip.reason).join(), label).toMatch(reason);
      expect(result.skipped[0]?.diff, label).toContain('@ultimat3/*');
      expect(one.files[DEPENDABOT_PATH], label).toBe(source);
    }
  });

  test('a rejected edit prints the standalone group to merge, never the patch it rejected', async () => {
    const flow = WITH_GROUPS.replace(
      "      # everything, small\n      dependencies:\n        patterns: ['*']\n        update-types: [minor, patch]\n",
      "      { dependencies: { patterns: ['*'] } }\n",
    );
    const [skip] = (await codemod.run(app(flow))).skipped;
    expect(skip?.reason).toContain('merge');
    expect(skip?.diff).not.toMatch(/^(---|\+\+\+|@@)/m);
    expect(skip?.diff).toMatch(/^ *ultimate:$/m);
  });
});

/** WITH_GROUPS's bun update with `groups` as given, nothing else moved. */
const grouped = (groups: string): string =>
  WITH_GROUPS.replace(
    "      # everything, small\n      dependencies:\n        patterns: ['*']\n        update-types: [minor, patch]\n",
    groups,
  );

describe('unit · codemod dependabot-group, a group that holds @ultimat3/* but does not move them as one', () => {
  const cases: readonly [string, string, RegExp][] = [
    [
      'exclude-patterns',
      "      ultimate:\n        patterns: ['@ultimat3/*']\n        exclude-patterns: ['@ultimat3/core']\n",
      /exclude-patterns/,
    ],
    [
      'update-types',
      "      ultimate:\n        patterns: ['@ultimat3/*']\n        update-types: [patch]\n",
      /update-types/,
    ],
    [
      'dependency-type',
      "      ours:\n        dependency-type: production\n        patterns: ['@ultimat3/*']\n",
      /dependency-type/,
    ],
    [
      'shadowed by an earlier group',
      "      everything:\n        patterns: ['*']\n      ultimate:\n        patterns: ['@ultimat3/*']\n        update-types: [patch]\n",
      /everything/,
    ],
    [
      'shadowed, even unrestricted itself',
      "      scoped:\n        patterns: ['@ultimat3/c*']\n      ultimate:\n        patterns: ['@ultimat3/*']\n",
      /scoped/,
    ],
  ];
  for (const [label, groups, why] of cases) {
    test(`${label}: reported for repair, the file untouched`, async () => {
      const source = grouped(groups);
      const one = app(source);
      const result = await codemod.run(one);
      expect(result.changed).toEqual([]);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]?.reason).toMatch(why);
      expect(result.skipped[0]?.diff).toMatch(/^ *ultimate:$/m);
      expect(one.files[DEPENDABOT_PATH]).toBe(source);
    });
  }

  test('first, unrestricted, an unrelated exclude and every update type listed: no change', async () => {
    const source = grouped(
      "      ultimate:\n        patterns: ['@ultimat3/*']\n        exclude-patterns: ['@types/*']\n        update-types: [major, minor, patch]\n      rest:\n        patterns: ['*']\n",
    );
    expect(await codemod.run(app(source))).toEqual({ changed: [], skipped: [] });
  });

  test('an earlier group no @ultimat3/* name can match does not shadow it', async () => {
    const source = grouped(
      "      types:\n        patterns: ['@types/*']\n      ultimate:\n        patterns: ['@ultimat3/*']\n",
    );
    expect(await codemod.run(app(source))).toEqual({ changed: [], skipped: [] });
  });
});
