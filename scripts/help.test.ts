// `bun run scripts/help.ts --json` is how an agent discovers what this repo can do to itself, so a
// missing command here is a command that does not exist as far as the reader is concerned.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun has no temp-directory native; one case needs a throwaway repo root on disk.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive; Bun.write takes one already joined.
import { join } from 'node:path';
import { VERIFY_STEP_NAMES } from '@ultimat3/cli';
import { findScripts, SCRIPTS } from './help';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

// `findScripts` reads every script in the tree, so the file runs on the repo-scan backstop.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const does = (command: string): string | undefined =>
  SCRIPTS.find((entry) => entry.command === command)?.does;

describe('unit · the script catalogue', () => {
  // It said "all 16 steps" while `VERIFY_STEP_NAMES` and CLAUDE.md both said 17. 18 as of 4.0.0,
  // when `seo` was mounted, 19 when `i18n` was, 21 with `exercise` — the literal below is the
  // deliberate half: adding a step must be an edit here too, so no step joins the gate without
  // somebody counting.
  test('the step count is projected from the step list, never restated', () => {
    expect(does('bun run scripts/verify.ts')).toContain(`all ${VERIFY_STEP_NAMES.length} steps`);
    expect(VERIFY_STEP_NAMES.length).toBe(21);
  });

  // The app gate is a headline command in CLAUDE.md and was absent, so an agent reading this
  // catalogue never learned the two tracked apps are gated at all.
  test('every script a contributor is told to run is listed', () => {
    for (const command of [
      'bun run scripts/reference-app-gate.ts',
      'bun run scripts/roadmap.ts',
      'bun run scripts/trust-publishers.ts',
      'bun run scripts/boundaries.ts',
      'bun run scripts/manifest.ts',
    ]) {
      expect(does(command), `${command} is missing from SCRIPTS`).toBeDefined();
    }
  });

  test('the app gate asserts every step and unpin is retained only for future pins', () => {
    expect(does('bun run scripts/reference-app-gate.ts')).toContain(
      'empty expectedRed tables assert every declared step',
    );
    const unpin = does('bun run scripts/reference-app-gate.ts --unpin <app>:<step>');
    expect(unpin).toContain('retained for future pins');
    expect(unpin).toContain('no tracked app currently has a pin to remove');
  });

  test('every entry names a distinct command and says what it does', () => {
    expect(new Set(SCRIPTS.map((entry) => entry.command)).size).toBe(SCRIPTS.length);
    for (const entry of SCRIPTS) expect(entry.does.length).toBeGreaterThan(10);
  });
});

describe('live tree · which script is for what', () => {
  const commands = async (...words: string[]) =>
    (await findScripts(repoRoot(), words)).map((entry) => entry.command);

  test('a word finds a script by its name or by what its header says, in the form to type', async () => {
    expect(await commands('budget')).toContain('bun run budget-raises');
    // Only the header of `vanished-tests` speaks of a split that drops a case.
    expect(await commands('vanished', 'BASE')).toEqual(['bun run scripts/vanished-tests.ts']);
  });

  test('a code finds the script that raises it', async () => {
    expect(await commands('X_TEST_VANISHED')).toContain('bun run scripts/vanished-tests.ts');
    // `X_PREFLIGHT_BASE_MISSING` is a code; the start of one is not.
    expect(await commands('X_PREFLIGHT_BASE_MISSING')).not.toEqual([]);
    expect(await commands('X_PREFLIGHT_BASE_MISS')).toEqual([]);
  });

  test('a code its helper raises finds the script, and one a comment names does not', async () => {
    // Raised in `lib/pin-edit.ts`, which every ratchet that places a pin reaches.
    expect(await commands('X_PIN_EDIT_UNPLACED')).toContain('bun run scripts/fix-prose.ts');
    const root = await mkdtemp(join(tmpdir(), 'help-codes-'));
    try {
      const script = (body: string): string =>
        `// Says what it does.\n${body}\nimport.meta.main;\n`;
      for (const [path, text] of [
        ['package.json', '{}'],
        ['scripts/lib/rule.ts', "export const judge = () => 'X_FAKE_RULE';\n"],
        ['scripts/raises.ts', script("import { judge } from './lib/rule';\njudge();")],
        ['scripts/speaks.ts', script("// 'X_FAKE_RULE' is the code of another one.")],
      ] as const)
        await Bun.write(join(root, path), text);
      expect((await findScripts(root, ['X_FAKE_RULE'])).map((entry) => entry.command)).toEqual([
        'bun run scripts/raises.ts',
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a runnable script in a folder is found, its child process and its helpers are not', async () => {
    expect(await commands('boot-large-app')).toContain(
      'bun run scripts/bench/boot-large-app.bench.ts',
    );
    expect(await commands('restart-bench-server')).toEqual([]);
    expect(await commands('scripts/lib/ratchet.ts')).toEqual([]);
  });

  test('what a script refuses to run without is in its command', async () => {
    const [distTag] = (await commands('dist-tag')).filter((one) => one.includes('dist-tag.ts'));
    expect(distTag).toBe('bun run scripts/dist-tag.ts --version 33.2.1');
    expect(await commands('scripts/pr-ready.ts')).toEqual(['bun run scripts/pr-ready.ts <number>']);
  });

  test('a script that writes by default is listed in the form that reports', async () => {
    expect(await commands('schema-dumps')).toEqual(['bun run schema-dumps --check']);
  });

  test('every script says what it does: an entry without a sentence helps nobody', async () => {
    const all = await findScripts(repoRoot(), ['']);
    expect(all.length).toBeGreaterThan(100);
    expect(all.filter((entry) => entry.does === '').map((entry) => entry.command)).toEqual([]);
  });

  test('nothing found is an empty answer, never the whole list', async () => {
    expect(await commands('no-such-word-anywhere')).toEqual([]);
  });
});
