// A control that gives up the ring of its own shows the focus on the box around it, and with an outline:
// a border that changes its colour alone is drawn in one colour where the reader's palette is forced.

import { expect, test } from 'bun:test';
import { Glob } from 'bun';

const COMPONENTS = Bun.fileURLToPath(new URL('.', import.meta.url));
/** What a sheet says for `:focus-within`, once for each box. Its source: to compile one takes seconds. */
const focused = (source: string): readonly string[] =>
  [...source.matchAll(/&:focus-within \{\n([\s\S]*?)\n {2}\}/g)].map(([, body = '']) => body);
/** Every outline that is set in `source`, as it is written. */
const outlines = (source: string): readonly string[] =>
  [...source.matchAll(/\boutline:\s*([^;]+);/g)].map(([, value = '']) => value);
const none = (value: string): boolean => /^(?:none|0)\b/.test(value);
/** These take it off an element that is no control, or draw it on the element themselves. */
const OWN = ['AppShell.module.scss', 'Tree.module.scss'];

test('the focus is drawn around each box whose control has no ring', async () => {
  const sheets = new Map<string, readonly string[]>();
  for await (const sheet of new Glob('*.module.scss').scan({ cwd: COMPONENTS })) {
    const source = await Bun.file(`${COMPONENTS}${sheet}`).text();
    if (!OWN.includes(sheet) && outlines(source).some(none)) sheets.set(sheet, focused(source));
  }
  // A sheet with no such box at all has taken the ring and given nothing for it.
  const drawn = (body: string) => outlines(body).some((value) => !none(value));
  const without = [...sheets].filter(([, boxes]) => boxes.length === 0 || !boxes.every(drawn));
  expect(without).toEqual([]);
  // The reading finds them, and a select looks as an input does, searchable or not.
  const input = sheets.get('Input.module.scss') ?? [];
  expect(input).toHaveLength(1);
  expect(sheets.get('Select.module.scss')).toEqual(input);
  expect(sheets.get('SearchableSelect.module.scss')).toEqual([...input, ...input]);
});
