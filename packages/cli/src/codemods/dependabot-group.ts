// `x new`'s dependabot.yml moves every `@ultimat3/*` package as ONE group (a lone bump is an
// install no release shipped). An update lacking one gets the scaffold's FIRST in `groups:`
// (Dependabot takes the first match); a narrowed or shadowed one is reported. The edit is re-read
// as YAML: anything else moved, the group is printed to merge by hand.

import { isJsonObject } from '@ultimat3/core';
import { DEPENDABOT_PATH, dependabot } from '../templates/github/dependabot.yml';
import type { Codemod, CodemodResult } from './codemod';
import { coverage } from './dependabot-group-coverage';
import { readText } from './engine-edits';
import { yamlMapping } from './yaml-mapping';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const GROUP = 'ultimate';
const PATTERN = '@ultimat3/*';
/** The ecosystems a `package.json` is watched under: `bun` today, `npm` in an older hand-written file. */
const ECOSYSTEMS: ReadonlySet<unknown> = new Set(['bun', 'npm']);
const ECOSYSTEM_LINE = /^( *)- package-ecosystem: *(['"]?)(bun|npm)\2 *(#.*)?$/;

type Mapping = Readonly<Record<string, unknown>>;

const groupsOf = (entry: Mapping): Mapping =>
  isJsonObject(entry['groups']) ? entry['groups'] : {};

const watched = (updates: readonly unknown[]): readonly Mapping[] =>
  updates.filter(
    (entry): entry is Mapping => isJsonObject(entry) && ECOSYSTEMS.has(entry['package-ecosystem']),
  );

/** The scaffold's own group, read off the template, so the two never drift. */
function templateGroup(): Mapping {
  const updates = yamlMapping(dependabot())?.['updates'];
  const group = groupsOf(watched(Array.isArray(updates) ? updates : [])[0] ?? {})[GROUP];
  return isJsonObject(group) ? group : { patterns: [PATTERN] };
}

const indentOf = (line: string): number => line.length - line.trimStart().length;
const isBody = (line: string): boolean => line.trim() !== '' && !line.trimStart().startsWith('#');

function groupBlock(indent: number, group: Mapping): readonly string[] {
  const pad = ' '.repeat(indent);
  const patterns = Array.isArray(group['patterns']) ? group['patterns'] : [PATTERN];
  return [
    `${pad}# Released in lockstep, so upgraded in lockstep: one PR, every update type. A major is`,
    `${pad}# \`x upgrade\`'s job — the PR says it is due; run \`bunx x upgrade\` on its branch.`,
    `${pad}${GROUP}:`,
    `${pad}  patterns: [${patterns.map((pattern) => `'${String(pattern)}'`).join(', ')}]`,
  ];
}

/** The group inserted into the update item whose `- package-ecosystem:` line is `lines[at]`. */
function insertGroup(lines: string[], at: number, group: Mapping): void {
  const item = indentOf(lines[at] ?? '');
  const key = item + 2;
  let end = at + 1;
  while (end < lines.length && !(lines[end]?.trim() !== '' && indentOf(lines[end] ?? '') <= item)) {
    end += 1;
  }
  const groups = new RegExp(`^ {${key}}groups: *(#.*)?$`);
  const head = lines.slice(at + 1, end).findIndex((line) => groups.test(line));
  if (head !== -1) {
    const child = lines.slice(at + head + 2, end).find(isBody);
    const indent = child !== undefined && indentOf(child) > key ? indentOf(child) : key + 2;
    lines.splice(at + head + 2, 0, ...groupBlock(indent, group));
    return;
  }
  let last = end - 1;
  while (last > at && lines[last]?.trim() === '') last -= 1;
  lines.splice(last + 1, 0, `${' '.repeat(key)}groups:`, ...groupBlock(key + 2, group));
}

/** The document the edit must parse to: the original, the group first in each pending update. */
function expected(document: Mapping, pending: ReadonlySet<Mapping>, group: Mapping): unknown {
  const updates = document['updates'];
  return {
    ...document,
    updates: (Array.isArray(updates) ? updates : []).map((entry: unknown) =>
      isJsonObject(entry) && pending.has(entry)
        ? { ...entry, groups: { [GROUP]: group, ...groupsOf(entry) } }
        : entry,
    ),
  };
}

const firstGroup = (document: unknown, entry: number): string | undefined => {
  const updates = isJsonObject(document) ? document['updates'] : undefined;
  const item: unknown = Array.isArray(updates) ? updates[entry] : undefined;
  return Object.keys(isJsonObject(item) ? groupsOf(item) : {})[0];
};

export const codemod: Codemod = {
  id: 'dependabot-group',
  since: '32.2.0',
  summary: `${DEPENDABOT_PATH} moves every @ultimat3/* package in one group, as x new writes it: a bump of one alone is an install no release shipped`,
  async run(app) {
    const file = await readText(app, DEPENDABOT_PATH);
    if (file === undefined) return NOTHING;
    const document = yamlMapping(file.text);
    const group = templateGroup();
    const skip = (reason: string): CodemodResult => ({
      changed: [],
      skipped: [{ path: DEPENDABOT_PATH, reason, diff: groupBlock(6, group).join('\n') }],
    });
    if (document === undefined) {
      return skip('it does not parse as a YAML mapping, so no group was added: add the one below');
    }
    const updates = Array.isArray(document['updates']) ? document['updates'] : [];
    const targets = watched(updates);
    const verdicts = targets.map((entry) => coverage(groupsOf(entry), PATTERN));
    for (const verdict of verdicts) {
      if (verdict.kind === 'restricted') {
        return skip(
          `its ${verdict.group} group holds ${PATTERN} but ${verdict.why}, so Dependabot can still bump one @ultimat3/* package alone and nothing was changed: make it the first group an @ultimat3/ name matches, with no exclude-patterns, update-types, dependency-type or applies-to narrowing it, as below`,
        );
      }
    }
    const pending = targets.filter((_, index) => verdicts[index]?.kind === 'ungrouped');
    if (pending.length === 0) return NOTHING;
    if (pending.some((entry) => Object.hasOwn(groupsOf(entry), GROUP))) {
      return skip(
        `a group named ${GROUP} already exists and holds no ${PATTERN}: add ${PATTERN} to its patterns, first in groups:`,
      );
    }
    const lines = file.text.split('\n');
    const items = lines.flatMap((line, at) => (ECOSYSTEM_LINE.test(line) ? [at] : []));
    if (items.length !== targets.length) {
      return skip(
        'its bun update is not spelled - package-ecosystem: bun on one line (a flow-style or reordered item), so no group was placed: add the one below first under its groups:',
      );
    }
    // Bottom-up, so an insert never moves a line still to be edited.
    for (let index = targets.length - 1; index >= 0; index -= 1) {
      const entry = targets[index];
      const at = items[index];
      if (entry !== undefined && at !== undefined && pending.includes(entry)) {
        insertGroup(lines, at, group);
      }
    }
    const after = lines.join('\n');
    const parsed = yamlMapping(after);
    const pendingAt = pending.map((entry) => updates.indexOf(entry));
    if (
      parsed === undefined ||
      !Bun.deepEquals(parsed, expected(document, new Set(pending), group)) ||
      pendingAt.some((entry) => firstGroup(parsed, entry) !== GROUP)
    ) {
      return skip(
        "the group could not be placed without changing anything else in the file (its groups: is flow-style, or laid out another way), so it was left alone: merge the group below into the bun update's groups: mapping by hand, as its first entry (in a flow-style mapping: ultimate: { patterns: [...] } first)",
      );
    }
    await app.write(DEPENDABOT_PATH, file.restore(after));
    return { changed: [DEPENDABOT_PATH], skipped: [] };
  },
};
