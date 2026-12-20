// The kit as the app's own formatter prints it: a fixture app with a strict Biome config (tabs, Markdown
// formatted, JSON always expanded, no bracket spacing, a narrow line) and the real Biome binary. The
// raw render fails that app's `biome check`; `formatAsApp`'s output passes it unchanged.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, no recursive remove and no symlink primitive.
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import type { ExecResult, Runner } from '../exec';
import { exec } from '../exec';
import { names } from '../templates/naming';
import { formatAsApp } from './managed';
import { kitFiles, kitMarkerFile } from './registry';

const REPO_BIOME = join(import.meta.dir, '../../../../node_modules/.bin/biome');

const STRICT = JSON.stringify({
  formatter: { indentStyle: 'tab', lineWidth: 60 },
  markdown: { formatter: { enabled: true } },
  json: { formatter: { expand: 'always', bracketSpacing: false } },
});
const STRICT_NO_MARKDOWN = JSON.stringify({
  ...(JSON.parse(STRICT) as Record<string, unknown>),
  markdown: { formatter: { enabled: false } },
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function strictApp(config: string | null = STRICT): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ultimate-kit-format-'));
  dirs.push(dir);
  if (config !== null) await Bun.write(join(dir, 'biome.json'), `${config}\n`);
  await mkdir(join(dir, 'node_modules', '.bin'), { recursive: true });
  await symlink(REPO_BIOME, join(dir, 'node_modules', '.bin', 'biome'));
  return dir;
}

const kit = () => [
  ...kitFiles(names('ledger-demo')),
  { ...kitMarkerFile(), contents: String(kitMarkerFile().contents) },
];

async function writeAll(dir: string, files: readonly { path: string; contents: string }[]) {
  await Promise.all(files.map((file) => Bun.write(join(dir, file.path), file.contents)));
}

const check = (dir: string, paths: readonly string[] = ['.claude']): Promise<ExecResult> =>
  exec([REPO_BIOME, 'check', ...paths], { cwd: dir });

const fence = (text: string): unknown => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  return match === null ? undefined : Bun.YAML.parse(match[1] ?? '');
};

describe('formatAsApp', () => {
  test('the fixture is strict: the raw render fails its biome check', async () => {
    const dir = await strictApp();
    await writeAll(dir, kit());
    expect((await check(dir)).ok).toBe(false);
  });

  test('Markdown off, as x new writes it: the whole formatted kit passes unchanged', async () => {
    const dir = await strictApp(STRICT_NO_MARKDOWN);
    const formatted = await formatAsApp(dir, kit());
    await writeAll(dir, formatted);
    const result = await check(dir, ['.claude']);
    expect([result.code, result.stdout + result.stderr]).toEqual([0, expect.any(String)]);
    // The marker took the app's style: a tab, always expanded.
    expect(formatted.find((file) => file.path === '.claude/kit.json')?.contents).toBe(
      '{\n\t"off": []\n}\n',
    );
  });

  // Biome 2.6.10 formats Markdown and reads front matter as Markdown: in design-research the
  // `paths:` line continues the `allowed-tools` list, its `*` pairs with `shot:*` as emphasis, and
  // both print as `_` — a corrupted permission and glob. That one render is kept as it is (its
  // front matter would mean something else); every other file passes unchanged. KEPT is exact: a
  // render reordered so `paths:` precedes the list turns this red until the row is removed.
  const KEPT: string[] = [];
  test('Markdown on: every file passes but the render whose meaning Biome would change', async () => {
    const dir = await strictApp();
    const raw = kit();
    const formatted = await formatAsApp(dir, raw);
    await writeAll(dir, formatted);
    const kept: string[] = [];
    for (const file of formatted) {
      if (!(await check(dir, [file.path])).ok) kept.push(file.path);
    }
    expect(kept).toEqual(KEPT);
    for (const [index, file] of formatted.entries()) {
      const before = raw[index]?.contents ?? '';
      expect([file.path, fence(file.contents)]).toEqual([file.path, fence(before)]);
    }
  });

  test('no biome config: the render is returned as it is, and nothing is spawned', async () => {
    const dir = await strictApp(null);
    const raw = kit();
    const runner: Runner = async () => expect.unreachable('spawned with no biome config');
    expect(await formatAsApp(dir, raw, runner)).toBe(raw);
  });

  // A formatter that re-reads `---` as a heading would leave a skill with no description: never
  // invoked. Whatever it printed, a front matter that parses differently keeps the render.
  test('output whose front matter means something else keeps the render', async () => {
    const dir = await strictApp();
    const [skill] = kitFiles(names('ledger-demo'));
    if (skill === undefined) return expect.unreachable('the kit renders no file');
    const runner: Runner = async (command) => ({
      command,
      code: 0,
      ok: true,
      stdout: skill.contents.replace(/^---\n/, '\n## '),
      stderr: '',
      durationMs: 1,
    });
    expect(await formatAsApp(dir, [skill], runner)).toEqual([skill]);
  });
});
