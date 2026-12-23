// The whole list, one app each (`every-codemod-fixture.ts`): on a Windows checkout every codemod
// makes the change it makes on an LF one, each file keeping its CRLF and its BOM, and a second run
// makes none. A codemod added with no app here is named.

import { describe, expect, test } from 'bun:test';
import { type Codemod, memoryCodemodApp } from './codemod';
import { runCodemods } from './engine';
import { appFor, offline } from './every-codemod-fixture';
import { CODEMODS } from './index';

const windows = (text: string): string => `\uFEFF${text.replaceAll('\n', '\r\n')}`;

async function hop(codemod: Codemod, files: Readonly<Record<string, string>>) {
  const app = memoryCodemodApp({ ...files });
  const run = async () => {
    const report = await runCodemods({
      app,
      codemods: [offline(codemod)],
      from: '0.0.0',
      to: '999.0.0',
      dryRun: false,
    });
    return report.applied.flatMap((one) => one.changed);
  };
  const changed = await run();
  const after = { ...app.files };
  return { changed, after, again: await run() };
}

/** Moved, not rewritten: the new path is the old file, so it keeps the old file's form. */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  'agent-kit': ['.claude/commands/app-verify.md', '.claude/agents/app-web.md'],
  'vendored-guards': ['guards/app-raw-fetch.ts'],
  'testing-kits-out-of-app': ['apps/web/testing/board/board.fixture.ts'],
};

describe('unit · every codemod, on a Windows checkout', () => {
  test('each one has an app it changes', () => {
    const missing = CODEMODS.filter((codemod) => appFor(codemod.id) === undefined);
    expect(missing.map((codemod) => codemod.id)).toEqual([]);
  });

  test.each(CODEMODS.map((codemod) => [codemod.id, codemod] as const))(
    '%s: the LF change, in CRLF, once',
    async (id, codemod) => {
      const files = appFor(id) ?? {};
      const lf = await hop(codemod, files);
      expect(lf.changed.length).toBeGreaterThan(0);
      expect(lf.again).toEqual([]);

      const held = Object.fromEntries(
        Object.entries(files).map(([path, text]) => [path, windows(text)]),
      );
      const crlf = await hop(codemod, held);
      expect(crlf.changed).toEqual(lf.changed);
      expect(crlf.again).toEqual([]);
      expect(Object.keys(crlf.after).sort()).toEqual(Object.keys(lf.after).sort());
      const moved = MOVED[id] ?? [];
      expect(moved.filter((path) => crlf.after[path] === undefined)).toEqual([]);
      for (const [path, text] of Object.entries(lf.after)) {
        // A file no checkout held before is written as the template spells it.
        const kept = path in files || moved.includes(path);
        expect([path, crlf.after[path]]).toEqual([path, kept ? windows(text) : text]);
      }
    },
  );
});
