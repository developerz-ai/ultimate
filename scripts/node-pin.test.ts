// Single responsibility: `mise.toml` is the toolchain a mise-managed checkout resolves (#1398) —
// Node pinned once there, read by every `actions/setup-node` in `.github/`, and Bun read from
// `.bun-version` through mise's idiomatic-file setting, never pinned a second time. `tsc`, `biome`
// and `lefthook` launch through `#!/usr/bin/env node`: a checkout with no global Node failed before
// typecheck or lint started.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive; Bun.file takes one already joined.
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const PIN_FILE = 'mise.toml';
/** release.yml's trusted publishing refuses an older Node. */
const FLOOR = [22, 14, 0] as const;

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

interface SetupNode {
  readonly file: string;
  readonly with: Readonly<Record<string, unknown>>;
}

/** Every `actions/setup-node` step in a workflow's jobs or a composite's `runs`. */
const setupNodes = (file: string, document: unknown): SetupNode[] => {
  const doc = record(document);
  const stepLists = [
    record(doc['runs'])['steps'],
    ...Object.values(record(doc['jobs'])).map((job) => record(job)['steps']),
  ];
  return stepLists
    .flatMap((steps) => listOf(steps).map(record))
    .filter((step) => String(step['uses'] ?? '').startsWith('actions/setup-node@'))
    .map((step) => ({ file, with: record(step['with']) }));
};

const githubFiles = async (): Promise<Map<string, string>> => {
  const files = new Map<string, string>();
  // `dot: true`: Bun.Glob matches nothing under `.github` without it on some Bun releases.
  // GitHub reads both extensions for a workflow and a composite's manifest.
  for (const pattern of ['.github/workflows/*.{yml,yaml}', '.github/actions/*/action.{yml,yaml}']) {
    for await (const path of new Bun.Glob(pattern).scan({ cwd: ROOT, dot: true })) {
      files.set(path, await Bun.file(join(ROOT, path)).text());
    }
  }
  // A glob that matched nothing would pass every check below with nothing checked.
  expect(files.has('.github/actions/setup/action.yml')).toBe(true);
  expect(files.has('.github/workflows/release.yml')).toBe(true);
  return files;
};

const miseConfig = async (): Promise<Readonly<Record<string, unknown>>> =>
  record(Bun.TOML.parse(await Bun.file(join(ROOT, PIN_FILE)).text()));

describe(`unit · ${PIN_FILE} · the one Node pin, and Bun read from .bun-version`, () => {
  test('it pins node, alone, to one exact patch at or above the release floor', async () => {
    const tools = record((await miseConfig())['tools']);
    // Bun stays in `.bun-version` (`scripts/bun-pin.test.ts`): a second Bun pin here would drift.
    expect(Object.keys(tools)).toEqual(['node']);
    const version = String(tools['node']);
    expect(version, 'an exact MAJOR.MINOR.PATCH, never a range or `lts`').toMatch(
      /^\d+\.\d+\.\d+$/,
    );
    const parts = version.split('.').map(Number);
    const below = FLOOR.findIndex((floor, at) => (parts[at] ?? 0) !== floor);
    expect(below === -1 || (parts[below] ?? 0) > (FLOOR[below] ?? 0)).toBe(true);
  });

  // mise ignores idiomatic version files by default (since 2025.10): without this setting
  // `.bun-version` pins nothing for it, and a mise box runs whatever Bun it carries.
  test('it makes mise read .bun-version, and enables nothing else', async () => {
    expect((await miseConfig())['settings']).toEqual({
      idiomatic_version_file_enable_tools: ['bun'],
    });
    expect(await Bun.file(join(ROOT, '.bun-version')).exists()).toBe(true);
  });
});

describe('unit · .github · every setup-node reads the pin file', () => {
  test('no workflow or composite names a Node version of its own', async () => {
    for (const [path, source] of await githubFiles()) {
      expect(source, `${path} spells a node-version: read ${PIN_FILE} instead`).not.toMatch(
        /^\s*node-version:/m,
      );
    }
  });

  // CI's other jobs run the runner's Node: downloading one per job costs more than the skew it
  // would close. The release publish is the job that already set Node up, so it reads the pin.
  test('the release publish sets Node up from the file, uncached, and every setup-node does', async () => {
    const steps: SetupNode[] = [];
    for (const [path, source] of await githubFiles()) {
      steps.push(...setupNodes(path, Bun.YAML.parse(source)));
    }
    expect(steps.map((step) => step.file)).toContain('.github/workflows/release.yml');
    for (const step of steps) {
      // setup-node prefers `node-version` over the file, in any spelling the text scan misses.
      expect(Object.keys(step.with), step.file).not.toContain('node-version');
      expect(step.with['node-version-file'], step.file).toBe(PIN_FILE);
      expect(step.with['package-manager-cache'], step.file).toBe(false);
    }
  });
});
