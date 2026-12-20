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
    const own = WITH_GROUPS.replace("patterns: ['*']", "patterns: ['@ultimat3/*', '*']");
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
});
