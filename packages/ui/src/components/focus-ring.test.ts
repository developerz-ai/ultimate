// A control that gives up the ring of its own shows the focus on the box around it, and with an outline:
// a border that changes its colour alone is drawn in one colour where the reader's palette is forced.

import { expect, test } from 'bun:test';
import { Glob } from 'bun';

const COMPONENTS = Bun.fileURLToPath(new URL('.', import.meta.url));
/** What a sheet says for `:focus-within`, once for each box. Its source: to compile one takes seconds. */
const focused = (source: string): readonly string[] =>
  [...source.matchAll(/&:focus-within \{\n([\s\S]*?)\n {2}\}/g)].map(([, body = '']) => body);

test('the focus is drawn around each box whose control has no ring', async () => {
  const sheets = new Map<string, readonly string[]>();
  for await (const sheet of new Glob('*.module.scss').scan({ cwd: COMPONENTS })) {
    const source = await Bun.file(`${COMPONENTS}${sheet}`).text();
    if (/outline:\s*(?:none|0)/.test(source)) sheets.set(sheet, focused(source));
  }
  const without = [...sheets].filter(([, boxes]) =>
    boxes.some((body) => !/outline:\s*(?!none|0)/.test(body)),
  );
  expect(without).toEqual([]);
  // The reading finds them, and a select looks as an input does, searchable or not.
  const input = sheets.get('Input.module.scss') ?? [];
  expect(input).toHaveLength(1);
  expect(sheets.get('Select.module.scss')).toEqual(input);
  expect(sheets.get('SearchableSelect.module.scss')).toEqual([...input, ...input]);
});
