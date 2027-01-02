// What a model's text can and cannot become: raw HTML is text, a `javascript:` link is text, a
// hostile 100 KB body parses under a ceiling, and the caps hold. Plus the working set itself.

import { describe, expect, test } from 'bun:test';
import { parseInline, safeMarkdownUrl } from './markdown-inline';
import { parseMarkdown } from './markdown-parse';
import {
  MARKDOWN_MAX_BLOCK_DEPTH,
  MARKDOWN_MAX_CHARS,
  MARKDOWN_MAX_INLINE_DEPTH,
  MARKDOWN_MAX_PADDED_CELLS,
  type MarkdownBlock,
  type MarkdownInline,
} from './markdown-tree';

/** Every string the tree carries, in order — what a renderer could ever emit as text. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(strings);
  return [];
}

const kinds = (nodes: readonly (MarkdownBlock | MarkdownInline)[]): string[] =>
  nodes.map((node) => node.kind);

/** CPU time of this thread: what other processes take on a busy machine is not the parser's cost. */
const cpuMs = (): number => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1_000;
};

describe('hostile input', () => {
  test('<script> is six characters of text, not an element', () => {
    const blocks = parseMarkdown('<script>alert(1)</script>');
    expect(blocks).toEqual([
      { kind: 'paragraph', children: [{ kind: 'text', text: '<script>alert(1)</script>' }] },
    ]);
  });

  test('an HTML block is a paragraph of text, attributes and all', () => {
    const [block] = parseMarkdown('<img src=x onerror="alert(1)">');
    expect(block?.kind).toBe('paragraph');
    expect(strings(block).join('')).toContain('onerror');
  });

  test('a javascript: link prints as its source and links nowhere', () => {
    for (const href of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'java\tscript:alert(1)',
      'data:text/html,x',
      'vbscript:x',
    ]) {
      const inline = parseInline(`[click](${href})`);
      expect(kinds(inline)).toEqual(['text']);
      expect(JSON.stringify(inline)).not.toContain('"link"');
    }
  });

  test('an unsafe image source is text too', () => {
    expect(kinds(parseInline('![x](javascript:alert(1))'))).toEqual(['text']);
  });

  test('only http, https, mailto and relative destinations are followed', () => {
    expect(safeMarkdownUrl('https://example.com')).toBe(true);
    expect(safeMarkdownUrl('mailto:a@b.c')).toBe(true);
    expect(safeMarkdownUrl('/docs#x')).toBe(true);
    expect(safeMarkdownUrl('tel:123')).toBe(false);
    expect(safeMarkdownUrl(' \u0001javascript:x')).toBe(false);
  });

  test('100 KB of * and [ parses under a time ceiling', () => {
    for (const unit of ['*', '[', '*[', '[*_~`', '[](', '**a', '![', '<http:', '\\*']) {
      const body = unit.repeat(Math.ceil(100_000 / unit.length));
      const began = cpuMs();
      const blocks = parseMarkdown(body);
      expect(cpuMs() - began).toBeLessThan(1_000);
      expect(strings(blocks).join('').length).toBeGreaterThan(0);
    }
  });

  test('100 KB of nested quote and list markers is capped, never a stack overflow', () => {
    for (const line of ['> '.repeat(5_000), '- '.repeat(5_000)]) {
      const began = cpuMs();
      const blocks = parseMarkdown(`${line}x`);
      expect(cpuMs() - began).toBeLessThan(1_000);
      let depth = 0;
      let at: unknown = blocks[0];
      while (typeof at === 'object' && at !== null && ('children' in at || 'items' in at)) {
        depth += 1;
        const node = at as { children?: unknown[]; items?: { children: unknown[] }[] };
        at = node.children?.[0] ?? node.items?.[0]?.children[0];
      }
      expect(depth).toBeLessThanOrEqual(MARKDOWN_MAX_BLOCK_DEPTH * 2);
    }
  });

  test('nested links stop at the inline cap and keep the rest as text', () => {
    const body = `${'['.repeat(5_000)}x${'](/u)'.repeat(5_000)}`;
    const depthOf = (nodes: readonly MarkdownInline[]): number =>
      Math.max(0, ...nodes.map((node) => ('children' in node ? 1 + depthOf(node.children) : 0)));
    const inline = parseInline(body);
    expect(depthOf(inline)).toBeLessThanOrEqual(MARKDOWN_MAX_INLINE_DEPTH + 1);
    expect(strings(inline).join('')).toContain('x');
  });

  test('past the size cap the remainder is one plain-text block', () => {
    const body = `${'line\n'.repeat(MARKDOWN_MAX_CHARS / 5)}# tail`;
    const blocks = parseMarkdown(body);
    expect(blocks.at(-1)).toEqual({ kind: 'text', text: expect.stringContaining('# tail') });
  });
});

describe('the working set', () => {
  test('headings, emphasis, code and strikethrough', () => {
    const [heading, para] = parseMarkdown('## Title\n\nSome **bold**, *em*, `code` and ~~gone~~.');
    expect(heading).toEqual({
      kind: 'heading',
      level: 2,
      children: [{ kind: 'text', text: 'Title' }],
    });
    expect(kinds((para as unknown as { children: MarkdownInline[] }).children)).toEqual([
      'text',
      'strong',
      'text',
      'em',
      'text',
      'code',
      'text',
      'del',
      'text',
    ]);
  });

  test('two trailing spaces break the line on the first line too, never at the end', () => {
    expect(parseMarkdown('  one  \ntwo  \nthree  ')).toEqual([
      {
        kind: 'paragraph',
        children: [
          { kind: 'text', text: 'one' },
          { kind: 'break' },
          { kind: 'text', text: 'two' },
          { kind: 'break' },
          { kind: 'text', text: 'three' },
        ],
      },
    ]);
    expect(parseMarkdown('Title  \n===')[0]).toEqual({
      kind: 'heading',
      level: 1,
      children: [{ kind: 'text', text: 'Title' }],
    });
  });

  test('setext headings', () => {
    expect(parseMarkdown('Title\n===')[0]).toMatchObject({ kind: 'heading', level: 1 });
    expect(parseMarkdown('Title\n---')[0]).toMatchObject({ kind: 'heading', level: 2 });
  });

  test('fences keep their text verbatim and an unclosed one stays open', () => {
    expect(parseMarkdown('```ts\nconst a = "<b>";\n```')[0]).toEqual({
      kind: 'code',
      info: 'ts',
      text: 'const a = "<b>";',
      open: false,
    });
    expect(parseMarkdown('```sh\nls')[0]).toEqual({
      kind: 'code',
      info: 'sh',
      text: 'ls',
      open: true,
    });
  });

  test('nested and task lists', () => {
    const [list] = parseMarkdown('- [x] done\n- [ ] todo\n  - child\n- plain');
    expect(list).toMatchObject({ kind: 'list', ordered: false });
    const items = (
      list as unknown as { items: { checked: boolean | null; children: MarkdownBlock[] }[] }
    ).items;
    expect(items.map((item) => item.checked)).toEqual([true, false, null]);
    expect(kinds(items[1]?.children ?? [])).toEqual(['paragraph', 'list']);
  });

  test('ordered lists keep their start', () => {
    expect(parseMarkdown('3. c\n4. d')[0]).toMatchObject({ kind: 'list', ordered: true, start: 3 });
  });

  test('tables with alignment', () => {
    const [table] = parseMarkdown('| a | b |\n|:--|--:|\n| 1 | 2 |\n| 3 |');
    expect(table).toMatchObject({ kind: 'table', align: ['start', 'end'] });
    expect((table as unknown as { rows: unknown[][] }).rows).toHaveLength(2);
  });

  test('quotes and rules', () => {
    expect(kinds(parseMarkdown('> quoted\n\n---'))).toEqual(['quote', 'rule']);
  });

  test('links, autolinks and images', () => {
    const inline = parseInline(
      '[a](https://x.test "T") <https://y.test> www.z.test, ![alt](/i.png)',
    );
    expect(
      inline.filter((node) => node.kind === 'link').map((node) => (node as { href: string }).href),
    ).toEqual(['https://x.test', 'https://y.test', 'https://www.z.test']);
    expect(inline.find((node) => node.kind === 'image')).toEqual({
      kind: 'image',
      src: '/i.png',
      alt: 'alt',
    });
  });

  test('a backslash escapes and two trailing spaces break', () => {
    expect(parseInline('\\*not em\\*')).toEqual([{ kind: 'text', text: '*not em*' }]);
    expect(kinds(parseInline('a  \nb'))).toEqual(['text', 'break', 'text']);
  });

  test('snake_case is not emphasis', () => {
    expect(parseInline('a_b_c')).toEqual([{ kind: 'text', text: 'a_b_c' }]);
  });
});

describe('unit · a body is read in time linear in its length', () => {
  // User-written text, parsed on the server during a render and again in every reader's tab. Each of
  // these grew fourfold per doubling: 64 KB of the first took 7 s. Linear, all of them are far under
  // the bound on any machine, so it measures the shape and not the hardware.
  const N = 200_000;
  const columns = Math.floor(Math.sqrt(N));
  test.each([
    ['a heading and a run of spaces', `# a${' '.repeat(N)}x`],
    ['a list item, spaces and a line separator', `- ${' '.repeat(N)}\u2028x`],
    ['a fence and a line separator', `${'`'.repeat(N)}\u2028x`],
    ['a tilde fence and a line separator', `${'~'.repeat(N)}\u2028x`],
    ['a heading and runs of closing marks', `# a${' #'.repeat(N / 2)}x`],
    ['a delimiter row and a run of spaces', `a|b\n--${' '.repeat(N)}x`],
    ['a delimiter row of many cells', `a|b\n${'|-'.repeat(N / 2)}x`],
    [
      'a wide table of one-cell rows',
      `${'a|'.repeat(columns)}\n${'-|'.repeat(columns)}\n${'|\n'.repeat(N / 2)}`,
    ],
    ['addresses ending in brackets', `http://a${')'.repeat(2_030)} `.repeat(N / 2_040)],
  ])('%s', (_label, body) => {
    const started = cpuMs();
    parseMarkdown(body);
    expect(cpuMs() - started).toBeLessThan(2_000);
  });

  test('a closing run is dropped, and one that touches the text is the text', () => {
    expect(parseMarkdown('## a  ##  ')).toEqual(parseMarkdown('## a'));
    expect(parseMarkdown('## a#')).toEqual([
      { kind: 'heading', level: 2, children: [{ kind: 'text', text: 'a#' }] },
    ]);
    expect(parseMarkdown('####### a')[0]?.kind).toBe('paragraph');
    // Only a newline ends a line, so a line separator inside a heading is part of it.
    expect(parseMarkdown('# a\u2028b')[0]?.kind).toBe('heading');
  });

  test('a short row is filled to the header, until one body has added its share of cells', () => {
    const table = parseMarkdown('a|b|c\n-|-|-\n1|2')[0];
    expect(table?.kind === 'table' && table.rows[0]?.length).toBe(3);
    const wide = parseMarkdown(
      `${'a|'.repeat(200)}\n${'-|'.repeat(200)}\n${'1|\n'.repeat(1_000)}`,
    )[0];
    const cells = wide?.kind === 'table' ? wide.rows.reduce((sum, row) => sum + row.length, 0) : 0;
    expect(cells).toBeLessThan(1_000 * 2 + MARKDOWN_MAX_PADDED_CELLS);
  });
});
