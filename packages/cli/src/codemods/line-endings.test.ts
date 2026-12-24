// The view every codemod runs over: LF in, the file's own line ending and BOM out, through a second
// view too (`x kit` runs `agent-kit` over one of its own), and a byte budget counted on what lands.

import { describe, expect, test } from 'bun:test';
import { AGENTS_MD_MAX_BYTES } from '@ultimat3/manifest';
import { type CodemodApp, memoryCodemodApp } from './codemod';
import { codemod as docsManyAgents, MANY_AGENTS_ROW } from './docs-many-agents';
import { lineEndingView, runCodemod } from './line-endings';

describe('unit · codemod line endings', () => {
  test('a write keeps its file’s form, a move its origin’s, a new file the text as given', async () => {
    const nested = (app: CodemodApp) => lineEndingView(lineEndingView(app));
    for (const viewOf of [lineEndingView, nested]) {
      const app = memoryCodemodApp({ 'a.ts': '\uFEFFa\r\nb\r\n', 'b.ts': 'a\nb\n' });
      const view = viewOf(app);
      expect(await view.read('a.ts')).toBe('a\nb\n');
      expect(await view.stored?.('a.ts', 'z\n')).toBe('\uFEFFz\r\n');
      await view.write('a.ts', 'a\nc\n');
      expect(app.files['a.ts']).toBe('\uFEFFa\r\nc\r\n');
      await view.write('moved.ts', 'a\nc\n', 'a.ts');
      expect(app.files['moved.ts']).toBe('\uFEFFa\r\nc\r\n');
      await view.write('new.ts', 'x\n');
      expect(app.files['new.ts']).toBe('x\n');
      await view.write('b.ts', 'c\n');
      expect(app.files['b.ts']).toBe('c\n');
      expect(await view.read('gone.ts')).toBeUndefined();
    }
  });

  // Biome's own default is a tab, and every JSON writer here prints two spaces: one key added to
  // x.verify.json re-indented all of it, and the app's lint was red on the file.
  test.each([
    ['a tab', '\t'],
    ['four spaces', '    '],
  ])(
    'a JSON file indented by %s is read in two spaces and written back in its own',
    async (_, unit) => {
      const held = `${JSON.stringify({ a: { b: ['x'] }, c: '  y' }, null, unit)}\n`;
      const app = memoryCodemodApp({
        'x.json': held.replaceAll('\n', '\r\n'),
        'a.md': `${unit}a\n`,
      });
      for (const view of [lineEndingView(app), lineEndingView(lineEndingView(app))]) {
        const read = (await view.read('x.json')) ?? '';
        expect(read).toBe(`${JSON.stringify(JSON.parse(held), null, 2)}\n`);
        await view.write('x.json', read);
        expect(app.files['x.json']).toBe(held.replaceAll('\n', '\r\n'));
        const more = { ...JSON.parse(read), d: { e: 1 } };
        const written = `${JSON.stringify(more, null, unit)}\n`.replaceAll('\n', '\r\n');
        expect(await view.stored?.('x.json', `${JSON.stringify(more, null, 2)}\n`)).toBe(written);
        // Only JSON: a leading space elsewhere may be the text itself.
        expect(await view.read('a.md')).toBe(`${unit}a\n`);
      }
    },
  );

  test('a JSON file of mixed indentation is read as it stands: no byte could be put back', async () => {
    const mixed = '{\n\t"a": {\n    "b": 1\n\t}\n}\n';
    const app = memoryCodemodApp({ 'x.json': mixed });
    expect(await lineEndingView(app).read('x.json')).toBe(mixed);
    await lineEndingView(app).write('x.json', mixed.replace('1', '2'));
    expect(app.files['x.json']).toBe(mixed.replace('1', '2'));
  });

  // The gate reads the file's bytes: 200 CRLF lines are 200 bytes the LF text does not show.
  test('a brief that only fits its budget as LF is refused the row on a CRLF checkout', async () => {
    const table = '| One way | generators, not hand-rolled files: `x` | review |\n';
    const room = AGENTS_MD_MAX_BYTES - Buffer.byteLength(`${table}${MANY_AGENTS_ROW}\n`) - 50;
    const brief = `${'x\n'.repeat(200)}${'y'.repeat(room - 401)}\n${table}`;
    const lf = memoryCodemodApp({ 'CLAUDE.md': brief });
    expect((await runCodemod(docsManyAgents, lf)).changed).toEqual(['CLAUDE.md']);
    const windows = brief.replaceAll('\n', '\r\n');
    const crlf = memoryCodemodApp({ 'CLAUDE.md': windows });
    const result = await runCodemod(docsManyAgents, crlf);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain(`${String(AGENTS_MD_MAX_BYTES)}-byte budget`);
    expect(crlf.files['CLAUDE.md']).toBe(windows);
  });
});
