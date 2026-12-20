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
import { kitVerdict } from '../app-kit-disk';
import { refreshKit } from '../cmd-kit';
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
const STRICT_CRLF = JSON.stringify({
  ...(JSON.parse(STRICT) as Record<string, unknown>),
  formatter: { indentStyle: 'tab', lineWidth: 60, lineEnding: 'crlf' },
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
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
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

  // A CRLF config prints the front matter with `\r\n`: the same YAML, so the formatted bytes are
  // the app's, as printed — never the LF render its own `biome check` refuses.
  test('Biome set to CRLF: every file takes CRLF as printed, and passes', async () => {
    const dir = await strictApp(STRICT_CRLF);
    const raw = kit();
    const formatted = await formatAsApp(dir, raw);
    await writeAll(dir, formatted);
    const lf = formatted.filter((file) => /(?<!\r)\n/.test(file.contents)).map((file) => file.path);
    expect(lf).toEqual([]);
    expect((await check(dir)).ok).toBe(true);
    for (const [index, file] of formatted.entries()) {
      expect([file.path, fence(file.contents)]).toEqual([
        file.path,
        fence(raw[index]?.contents ?? ''),
      ]);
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

// The writer and the judge, not the formatter alone: `x kit` writes through `managedKit`, and the
// gate judges against the same bytes. A writer back on the raw render fails the strict app's
// `biome check` (the first test above); a judge on another render reports drift on a fresh kit.
describe('refreshKit on a strict app', () => {
  test('the written kit passes the app check, and kitVerdict finds no drift in it', async () => {
    const dir = await strictApp(STRICT_NO_MARKDOWN);
    const refresh = await refreshKit(dir);
    expect(refresh.findings).toEqual([]);
    expect(refresh.written.length).toBeGreaterThan(0);
    const result = await check(dir);
    expect([result.code, result.stdout + result.stderr]).toEqual([0, expect.any(String)]);
    expect((await kitVerdict(dir)).findings).toEqual([]);
  });
});
