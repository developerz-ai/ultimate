// `x new` says at the end that this machine has no browser, with the command that installs one: the
// gate's e2e step is red without it, and a minute into the first `bun run verify` is late to hear it.

import { describe, expect, test } from 'bun:test';
// why: Bun has no chmod, and the stand-in browser has to be executable.
import { chmod } from 'node:fs/promises';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTree } from '@ultimat3/testing';
import { REQUIRED_BUN } from './app-root';
import { newCommand } from './cmd-new';
import type { CommandResult } from './output';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import { browserInstallCommand } from './verify-e2e';

/** A path that is not there is no browser, on a machine with Chrome too: `CHROME_PATH` decides. */
const NO_BROWSER = { CHROME_PATH: '/nonexistent/chrome-for-x-new' };

const scaffold = async (
  cwd: string,
  env: Readonly<Record<string, string>>,
  flags: readonly string[] = [],
): Promise<CommandResult> =>
  newCommand.run({
    args: parseArgs(['new', 'demo-app', '--no-git', ...flags], SPECS),
    cwd,
    runner: () => expect.unreachable('--no-git runs no program'),
    env,
    bunVersion: REQUIRED_BUN,
  });

const said = (result: CommandResult): string => (result.lines ?? []).join('\n');

describe('unit · x new · the browser the gate will drive', () => {
  test('none on this machine: one line with the install command, and the app is still written', async () => {
    await using tree = tempTree('x-new-browser-');
    const result = await scaffold(tree.path, NO_BROWSER);
    expect(result.ok).toBe(true);
    const install = browserInstallCommand(process.platform);
    expect(said(result)).toContain(install);
    // What a line says, `--json` says: an agent reads no line.
    expect(result.data).toMatchObject({ browser: { path: null, e2eRequired: true, install } });
  });

  test('one is here: nothing is said, and the data names it', async () => {
    await using tree = tempTree('x-new-browser-');
    const chrome = join(tree.path, 'chrome');
    await Bun.write(chrome, '#!/bin/sh\necho "Google Chrome 159.0.0.1"\n');
    await chmod(chrome, 0o755);
    const result = await scaffold(tree.path, { CHROME_PATH: chrome });
    expect(said(result)).not.toContain('e2e browser');
    expect(result.data).toMatchObject({
      browser: { path: chrome, e2eRequired: true, install: null },
    });
  }, 30_000);

  // A shape with no page has no e2e floor, so a missing browser costs its gate nothing.
  test('an app whose gate drives no browser is told nothing', async () => {
    await using tree = tempTree('x-new-browser-');
    const result = await scaffold(tree.path, NO_BROWSER, ['--shape', 'api']);
    expect(said(result)).not.toContain('e2e browser');
    expect(result.data).toMatchObject({
      browser: { path: null, e2eRequired: false, install: null },
    });
  });
});

// Two gate parts within minutes, 2026-12-25: the first scaffold of a run started the runner's Chrome,
// cold, and was killed at its 5 s for a question it never asked.
test('every test that runs x new or x doctor names the browser', async () => {
  const silent: string[] = [];
  let ran = 0;
  for await (const file of new Bun.Glob('*.test.ts').scan(import.meta.dir)) {
    const text = await Bun.file(join(import.meta.dir, file)).text();
    if (!/\b(?:newCommand|doctorCommand)\s*\.run\(/.test(text)) continue;
    ran += 1;
    if (!/\bCHROME_PATH\b|\bNAMED_BROWSER\b/.test(text)) silent.push(file);
  }
  expect(ran).toBeGreaterThan(5);
  expect(silent, 'pass `env: NAMED_BROWSER` (named-browser-fixture.ts) to the command').toEqual([]);
});
