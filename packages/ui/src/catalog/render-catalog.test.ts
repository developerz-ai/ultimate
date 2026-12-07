// The components-only page another package (`@ultimat3/effects`) renders with ui's builder: the
// same component sections ui's own page carries, under that package's title, and no ui tokens.

import { describe, expect, test } from 'bun:test';
import type { ComponentDoc } from './parse-component';
import { CATALOG_BANNER, renderCatalog, renderComponentsCatalog } from './render-catalog';

const DOCS: readonly ComponentDoc[] = [
  {
    name: 'Aurora',
    summary: 'A drifting gradient behind a hero.',
    props: [{ name: 'tone', type: "'accent' | 'info'", required: false, doc: 'The hue.' }],
  },
  { name: 'Noise', summary: 'Film grain.', props: [] },
];

describe('renderComponentsCatalog', () => {
  const page = renderComponentsCatalog('@ultimat3/effects', DOCS);

  test('titles the page and its import path with the package it was given', () => {
    expect(page).toContain('# @ultimat3/effects catalog\n');
    expect(page).toContain('Import all of it from `@ultimat3/effects`.');
    expect(page).toContain('2 components: `Aurora` · `Noise`');
  });

  test('carries a generated banner, and not ui’s, which names packages/ui/src', () => {
    expect(page.startsWith('<!-- GENERATED')).toBe(true);
    expect(page.startsWith(CATALOG_BANNER)).toBe(false);
  });

  test('each component section is byte-for-byte the one ui’s own page renders', () => {
    const ui = renderCatalog(DOCS);
    const section = (text: string): string =>
      text.slice(text.indexOf('### Aurora'), text.indexOf('### Noise') + '### Noise'.length);
    expect(section(page)).toBe(section(ui));
    expect(page).toContain("| `tone` | `'accent' \\| 'info'` | — | The hue. |");
    expect(page).toContain('_No props._');
  });

  test('renders no ui vocabulary or token table', () => {
    expect(page).not.toContain('## Vocabulary');
    expect(page).not.toContain('## Tokens');
    expect(page.endsWith('\n')).toBe(true);
  });
});

/** Reads a prop row back the way markdown does, so escaping errors show up as wrong cells. */
function cellsOf(page: string, prop: string): string[] {
  const row =
    page.split('\n').find((line) => line.startsWith(`| \`${prop}\` |`)) ??
    expect.unreachable(`missing row for ${prop}`);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < row.length; i += 1) {
    const char = row[i];
    if (char === '\\' && (row[i + 1] === '\\' || row[i + 1] === '|')) {
      current += row[i + 1];
      i += 1;
      continue;
    }
    if (char === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells.slice(1, -1);
}

function pageWithDoc(doc: string): string {
  return renderComponentsCatalog('@ultimat3/test', [
    {
      name: 'Escape',
      summary: 'Escaping.',
      props: [{ name: 'value', type: 'string', required: true, doc }],
    },
  ]);
}

describe('cell escaping', () => {
  test('a plain backslash is double-escaped in markdown and reads back unchanged', () => {
    const text = String.raw`C:\path\to\thing`;
    const page = pageWithDoc(text);
    expect(page).toContain(String.raw`C:\\path`);
    expect(cellsOf(page, 'value')[3]).toBe(text);
  });

  test('a pipe stays inside one notes cell', () => {
    const text = "'accent' | 'info'";
    const cells = cellsOf(pageWithDoc(text), 'value');
    expect(cells).toHaveLength(4);
    expect(cells[3]).toBe(text);
  });

  test('a backslash before a pipe keeps both literal characters in one cell', () => {
    const text = String.raw`a\|b`;
    const cells = cellsOf(pageWithDoc(text), 'value');
    expect(cells).toHaveLength(4);
    expect(cells[3]).toBe(text);
  });
});
