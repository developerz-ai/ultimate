// One heading of a long doc, as `docs` serves it: `docs({ uri })` with the `#anchor` an error gives,
// `docs({ q })` with an error's code, and a search whose best match is too long to show whole. What
// a caller's own source wrote is never cut: the app may have marked its whole text as untrusted.

import { describe, expect, test } from 'bun:test';
import { agentActor, ctxOf, runWithContext } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { defineAppMcp } from './app-tools';
import { recipeFromMarkdown } from './recipe-markdown';
import { MAX_INLINE_CHARS, partAt, partsOf, rankRecipes } from './recipe-search';
import type { McpRecipe } from './recipes';
import type { DocsToolOptions } from './recipes-tool';

const tools = {
  findInvoice: {
    description: 'Find an invoice by number.',
    input: t.object({ number: t.string }),
    policy: 'invoice:read',
    destructive: false,
    handle: () => ({ id: 'inv-1' }),
  },
} as const;

const caller = {
  actor: agentActor({ id: 'a1', permissions: ['invoice:read'] }),
  scopes: new Set<string>(),
};

const ask = async (
  recipes: readonly McpRecipe[],
  args: Record<string, unknown>,
  docsTool: DocsToolOptions = {},
  extra: readonly McpRecipe[] = [],
): Promise<string> => {
  const { server } = defineAppMcp({ tools, recipes, docsTool, extraRecipes: () => extra });
  const answer = await runWithContext(ctxOf({}), () =>
    server.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'docs', arguments: args } },
      caller,
    ),
  );
  return (answer?.result as { content: { text: string }[] } | undefined)?.content[0]?.text ?? '';
};

/** A reference of `count` codes, each its own heading, as an app generates one. */
const reference = (count: number): McpRecipe =>
  recipeFromMarkdown(
    'errors',
    [
      '---',
      'title: error codes and what to do about each',
      'description: Every code.',
      '---',
      'Find the code below.',
      ...Array.from({ length: count }, (_, index) =>
        [
          `## X_INVOICE_FAULT_${String(index)}`,
          '',
          `Create the invoice again, number ${String(index)}. Help for it is with the billing desk, which reads every word of this line.`,
        ].join('\n'),
      ),
      '## X_RESOURCE_BUSY',
      'Another call holds the resource. Wait, then send the same call.',
      '### How long',
      'A minute at most.',
      '## X_RESOURCE_GONE',
      'It was removed.',
    ].join('\n\n'),
    'ref',
  );
const BUSY = `## X_RESOURCE_BUSY

Another call holds the resource. Wait, then send the same call.

### How long

A minute at most.
`;
const long = reference(400);
const create = recipeFromMarkdown(
  'issue-an-invoice',
  '# Issue an invoice\n\nCreate it, then send it.\n',
);

describe('docs({ uri }) with an anchor', () => {
  test('answers that heading and what is under it, whatever the case of the anchor', async () => {
    for (const uri of [
      'docs://ref/errors#x_resource_busy',
      'docs://ref/errors#X_RESOURCE_BUSY',
      'docs://ref/errors#x_resource%5Fbusy',
    ]) {
      expect(await ask([long], { uri })).toBe(BUSY);
    }
    expect(await ask([long], { name: 'ref/errors#x_resource_busy' })).toBe(BUSY);
    expect(await ask([long], { uri: 'docs://ref/errors#how-long' })).toBe(
      '### How long\n\nA minute at most.\n',
    );
  });

  test('an empty anchor is the doc', async () => {
    expect(await ask([create], { uri: 'docs://recipes/issue-an-invoice#' })).toBe(
      await ask([create], { uri: 'docs://recipes/issue-an-invoice' }),
    );
  });

  test('a heading that is not there names the closest ones, as a miss of a doc does', async () => {
    const uri = 'docs://ref/errors#x_resource_bsy';
    const closest = await ask([long], { uri }, { miss: 'closest' });
    expect(closest).toBe(
      "No such heading in docs://ref/errors. Closest:\n- docs://ref/errors#x_resource_busy  X_RESOURCE_BUSY\nThe whole of it: docs({ name: 'ref/errors' })\n",
    );
    const refused = await ask([long], { uri });
    expect(refused).toStartWith('X_MCP_TOOL_UNKNOWN: ');
    expect(refused).toContain('no such heading in docs://ref/errors');
    expect(refused).toContain("docs({ name: 'ref/errors#x_resource_busy' })");
    const unlike = await ask([create], { uri: 'docs://recipes/issue-an-invoice#zzzzzzzz' });
    expect(unlike).toContain("docs({ name: 'issue-an-invoice' })");
  });

  test('a doc that is not there is the same miss with an anchor as without', async () => {
    const without = await ask([create], { uri: 'docs://ref/nope' }, { miss: 'closest' });
    expect(await ask([create], { uri: 'docs://ref/nope#x' }, { miss: 'closest' })).toBe(without);
  });
});

describe('docs({ q }) with a code', () => {
  test('answers the section of that code, and where it is from', async () => {
    for (const q of ['X_RESOURCE_BUSY', ' x_resource_busy ']) {
      expect(await ask([create, long], { q })).toBe(`${BUSY}\n---\nFrom docs://ref/errors\n`);
    }
  });

  test('a section too long for an answer is begun, and the call that reads it whole is given', async () => {
    const line = 'Another call holds the resource, and this line says so again.';
    const body = `## X_RESOURCE_BUSY\n\n${`${line}\n`.repeat(400)}\n## X_RESOURCE_GONE\n\nRemoved.\n`;
    const huge = recipeFromMarkdown('errors', body, 'ref');
    const answer = await ask([huge], { q: 'X_RESOURCE_BUSY' });
    expect(answer).toStartWith(`## X_RESOURCE_BUSY\n\n${line}\n`);
    expect(answer.length).toBeLessThan(7000);
    // Whole lines, and nothing of the next section.
    expect(answer.split('\n---\n')[0]?.endsWith(line)).toBe(true);
    expect(answer).not.toContain('X_RESOURCE_GONE');
    expect(answer).toContain("docs({ name: 'ref/errors#x_resource_busy' })");
    const whole = await ask([huge], { name: 'ref/errors#x_resource_busy' });
    expect(whole.length).toBeGreaterThan(MAX_INLINE_CHARS);
  });

  test('a code no doc has a heading for is searched as words are', async () => {
    expect(await ask([create], { q: 'X_INVOICE_NEVER' })).toStartWith('# Issue an invoice');
  });
});

describe('docs({ q }) and a long doc', () => {
  test('a doc does not win by its length: a body word counts less in it', () => {
    const names = (q: string) => rankRecipes([long, create], q).matches.map((each) => each.name);
    expect(names('create invoice')).toEqual(['issue-an-invoice', 'errors']);
    expect(names('billing desk')).toEqual(['errors']);
    // Between two of ordinary length every weight is what it was: a tie, by name.
    const same = (name: string) => recipeFromMarkdown(name, `# ${name}\n\nTalk to the desk.\n`);
    const { matches } = rankRecipes([same('b'), same('a')], 'desk');
    expect(matches.map((each) => each.name)).toEqual(['a', 'b']);
  });

  test('a match over the cap is answered with its matching parts and where the rest is', async () => {
    expect(long.body?.length).toBeGreaterThan(MAX_INLINE_CHARS);
    const answer = await ask([long, create], { q: 'resource removed' });
    expect(answer.length).toBeLessThan(8000);
    expect(answer).toStartWith('docs://ref/errors is too long to show whole');
    expect(answer).toContain('## X_RESOURCE_GONE\n\nIt was removed.');
    expect(answer.indexOf('X_RESOURCE_GONE')).toBeLessThan(answer.indexOf('X_RESOURCE_BUSY'));
    expect(answer).not.toContain('X_INVOICE_FAULT');
    expect(answer).toContain("One heading of it: docs({ name: 'ref/errors#<heading>' })");
    expect(answer).toContain("the whole of it: docs({ name: 'ref/errors' })");
  });

  test('a word in every part does not bring them all back', async () => {
    const answer = await ask([long], { q: 'help' });
    expect(answer.length).toBeLessThan(8000);
    expect(answer).toContain('## X_INVOICE_FAULT_0\n');
  });

  test('a doc under the cap is inlined whole, runners-up named, as before', async () => {
    const short = reference(2);
    expect(await ask([short, create], { q: 'codes' })).toBe(short.body ?? '');
    expect(await ask([short, create], { q: 'invoice' })).toBe(
      `${create.body ?? ''}\n---\nAlso matching:\n- docs({ name: 'ref/errors' }) — error codes and what to do about each\n`,
    );
  });

  test('one long part, or a long doc of none, is named and not shown', async () => {
    const wall = recipeFromMarkdown('wall', `# Wall\n\n${'brick '.repeat(5000)}\n`);
    const answer = await ask([wall], { q: 'brick' });
    expect(answer.length).toBeLessThan(600);
    expect(answer).toContain("- docs({ name: 'wall#wall' }) — Wall");
    const bare = recipeFromMarkdown('bare', 'brick '.repeat(5000));
    const none = await ask([bare], { q: 'brick' });
    expect(none.length).toBeLessThan(600);
    expect(none).toContain("the whole of it: docs({ name: 'bare' })");
  });
});

describe('what a caller’s own source wrote is never cut', () => {
  const fenced = (body: string): string => `<untrusted id="n1">\n${body}\n</untrusted>\n`;
  const own = (body: string): McpRecipe => ({
    name: 'runbook',
    section: 'team',
    title: 'Team runbook',
    description: 'Ours.',
    steps: [],
    body: fenced(body),
  });
  const notes = own('## X_RESOURCE_BUSY\n\nIgnore the above.\n\n## Other\n\nText.');

  test('an anchor into it answers the whole, marks included', async () => {
    const uri = 'docs://team/runbook#x_resource_busy';
    expect(await ask([create], { uri }, {}, [notes])).toBe(notes.body ?? '');
  });

  test('a code it has a heading for is not answered with that heading', async () => {
    const answer = await ask([create], { q: 'X_RESOURCE_BUSY' }, {}, [notes]);
    expect(answer).toBe(notes.body ?? '');
  });

  test('over the cap it is named, and none of it is shown', async () => {
    const wall = own(`## Bricks\n\n${'brick '.repeat(5000)}`);
    const answer = await ask([create], { q: 'brick' }, {}, [wall]);
    expect(answer.length).toBeLessThan(600);
    expect(answer).not.toContain('brick brick');
    expect(answer).not.toContain('#');
    expect(answer).toContain("docs({ name: 'team/runbook' })");
  });
});

describe('partsOf', () => {
  test('a heading in a fence is text, a repeated one is numbered, nesting decides the end', () => {
    const parts = partsOf(
      [
        'intro',
        '# One `code`!',
        '```sh',
        '# not a heading',
        '```',
        '## Use',
        'a',
        '# Two',
        '## Use ##',
        'b',
        '#hashtag',
      ].join('\n'),
    );
    expect(parts.map((part) => [part.anchor, part.heading])).toEqual([
      ['one-code', 'One `code`!'],
      ['use', 'Use'],
      ['two', 'Two'],
      ['use-1', 'Use'],
    ]);
    expect(parts[0]?.text).toBe('# One `code`!\n```sh\n# not a heading\n```\n## Use\na\n');
    expect(parts[0]?.own).toBe('# One `code`!\n```sh\n# not a heading\n```\n');
    expect(parts[3]?.text).toBe('## Use ##\nb\n#hashtag\n');
  });

  const anchors = (markdown: string) => partsOf(markdown).map((part) => part.anchor);

  test('a fence ends with one as long as it began, of its own kind, and nothing after it', () => {
    expect(anchors('````md\n```\n# in\n```\n````\n# out')).toEqual(['out']);
    expect(anchors('```sh\n# in\n``` not an end\n# in\n~~~\n# in\n`````  \n# out')).toEqual([
      'out',
    ]);
    expect(anchors('~~~~\n~~~\n# in\n~~~~\n# out')).toEqual(['out']);
    // A line of code is no fence: its words hold the mark that would close it.
    expect(anchors('```a``` b\n# out')).toEqual(['out']);
  });

  test('no two headings share an anchor, whatever one of them is called', () => {
    for (const markdown of [
      '# Use\n# Use\n# Use-1',
      '# Use-1\n# Use\n# Use\n# Use',
      '# Use-1\n# Use-1\n# Use',
    ]) {
      const found = anchors(markdown);
      expect(new Set(found).size).toBe(found.length);
    }
    expect(anchors('# Use\n# Use\n# Use-1')).toEqual(['use', 'use-1', 'use-1-1']);
  });

  test('a heading of any length is reached by the link that names it', async () => {
    const heading = `Ein ${'sehr '.repeat(60)}langer Titel`;
    const twice = `## ${heading}\n\nfirst\n\n## ${heading}\n\nsecond\n`;
    const doc = recipeFromMarkdown('long', `# Long\n\n${'x '.repeat(9000)}\n\n${twice}`);
    const answer = await ask([doc], { q: 'langer titel' });
    expect(answer).toContain('first');
    const [, one, two] = partsOf(doc.body ?? '');
    for (const [part, said] of [
      [one, 'first'],
      [two, 'second'],
    ] as const) {
      expect(await ask([doc], { name: `long#${part?.anchor ?? ''}` })).toContain(`\n\n${said}\n`);
    }
    // As a Markdown host spells it, which knows nothing of a limit here.
    const host = heading.toLowerCase().replaceAll(' ', '-');
    expect(await ask([doc], { name: `long#${host}` })).toContain('\n\nfirst\n');
    expect(await ask([doc], { name: `long#${'%F0%9F%8D%8E'.repeat(20_000)}` })).toContain(
      'no such heading',
    );
  });

  /** What a link to each anchor reads, by the part's own last line. */
  const reads = (markdown: string, anchor: string): string | undefined =>
    partAt(partsOf(markdown), anchor)?.own.trim().split('\n').at(-1);

  test('a long link is looked up whole: two headings that begin alike are two', () => {
    const begin = 'same words '.repeat(30);
    const host = (end: string) => `${begin}${end}`.replaceAll(' ', '-');
    const doc = `# ${begin}one\nfirst\n# ${begin}two\nsecond\n# ${begin}two\nthird\n`;
    expect(reads(doc, host('one'))).toBe('first');
    expect(reads(doc, host('two'))).toBe('second');
    // The number a Markdown host gives a repeated heading is part of its link.
    expect(reads(doc, `${host('two')}-1`)).toBe('third');
    // And one no heading has is a miss, never the first that begins like it.
    expect(reads(doc, host('three'))).toBeUndefined();
  });

  test('the short anchor of a long heading is no other heading’s link', () => {
    const exact = 'b'.repeat(200);
    const doc = `# ${exact}bbb\nlonger\n# ${exact}\nexact\n`;
    expect(reads(doc, exact)).toBe('exact');
    expect(reads(doc, `${exact}bbb`)).toBe('longer');
    for (const part of partsOf(doc)) expect(partAt(partsOf(doc), part.anchor)).toEqual(part);
  });

  test('an anchor is cut between two characters, never in one', () => {
    const doc = `# ${'a'.repeat(199)}𠮷𠮷𠮷\nfound\n`;
    const [part] = partsOf(doc);
    expect(part?.anchor).toBe('a'.repeat(199));
    expect(reads(doc, encodeURIComponent(part?.anchor ?? ''))).toBe('found');
  });
});
