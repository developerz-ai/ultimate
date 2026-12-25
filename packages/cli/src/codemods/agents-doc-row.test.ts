// A brief's rows, where an app keeps its brief in two files: each row is changed in the file that
// holds it, and one no file holds is said once, not once per file.

import { describe, expect, test } from 'bun:test';
import { editBrief } from './agents-doc-row';
import { memoryCodemodApp } from './codemod';
import type { SnippetEdit } from './engine-edits';

const POINTER = 'See AGENTS.md.\n';
const EDITS: readonly SnippetEdit[] = [
  { from: '| Polling | old |', to: '| Polling | new |', optional: true },
  {
    from: '| Islands | a |',
    to: '| Islands | a |\n| Mounts | b |',
    optional: true,
    owes: (text) => !text.includes('Mounts'),
  },
];
const TABLE = '| Polling | old |\n| Islands | a |\n';
const EDITED = '| Polling | new |\n| Islands | a |\n| Mounts | b |\n';

describe('unit · editBrief', () => {
  test('a CLAUDE.md that points at AGENTS.md: the rows are changed there, once', async () => {
    const app = memoryCodemodApp({ 'CLAUDE.md': POINTER, 'AGENTS.md': TABLE });
    expect(await editBrief(app, EDITS)).toEqual({ changed: ['AGENTS.md'], skipped: [] });
    expect(app.files).toEqual({ 'CLAUDE.md': POINTER, 'AGENTS.md': EDITED });
    expect(await editBrief(app, EDITS)).toEqual({ changed: [], skipped: [] });
  });

  test('two whole copies: neither is left behind', async () => {
    const app = memoryCodemodApp({ 'CLAUDE.md': TABLE, 'AGENTS.md': TABLE });
    expect((await editBrief(app, EDITS)).changed).toEqual(['CLAUDE.md', 'AGENTS.md']);
    expect(app.files).toEqual({ 'CLAUDE.md': EDITED, 'AGENTS.md': EDITED });
    expect(await editBrief(app, EDITS)).toEqual({ changed: [], skipped: [] });
  });

  test('a row neither holds is listed once, at the file that holds the others', async () => {
    const app = memoryCodemodApp({ 'CLAUDE.md': POINTER, 'AGENTS.md': '| Polling | old |\n' });
    const { changed, skipped } = await editBrief(app, EDITS);
    expect(changed).toEqual(['AGENTS.md']);
    expect(skipped.map((one) => one.path)).toEqual(['AGENTS.md']);
    expect(skipped[0]?.diff).toContain('| Mounts | b |');
  });
});
