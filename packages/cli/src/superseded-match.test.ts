import { describe, expect, test } from 'bun:test';
import { SUPERSEDED_WORKAROUNDS } from './superseded';
import { commentBlocks, matchSuperseded } from './superseded-match';

const ids = (path: string, text: string): readonly string[] =>
  matchSuperseded(path, text, SUPERSEDED_WORKAROUNDS).map((hit) => hit.id);

const page = (comment: string, mode: string): string =>
  [
    "import { defineRoute } from '@ultimat3/render';",
    '',
    'export const config = defineRoute({',
    comment,
    `  render: '${mode}',`,
    "  hydrate: 'visible',",
    '});',
  ].join('\n');

describe('unit · comment blocks', () => {
  test('consecutive comment lines are one block; code ends it', () => {
    const blocks = commentBlocks('a.ts', '// one\n// two\nconst x = 1;\n/** three\n * four */');
    expect(blocks.map((block) => [block.start, block.end, block.text])).toEqual([
      [1, 2, 'one two'],
      [4, 5, 'three four'],
    ]);
  });

  // A block comment's unstarred lines are comment, not code: an example inside it is never the
  // construct, and its lines join the note they belong to.
  test('an unstarred line inside a /* */ block is comment, up to the line that closes it', () => {
    const text = '/*\n Example:\n   lock(1);\n done */ f();\nconst x = 1;';
    expect(
      commentBlocks('a.ts', text).map((block) => [block.start, block.end, block.text]),
    ).toEqual([[1, 4, 'Example: lock(1); done']]);
    const lock = '/** How not to lock:\n\n  await sql`select pg_advisory_xact_lock(1)`;\n*/\nf();';
    expect(ids('apps/web/api/pay.ts', lock)).toEqual([]);
  });

  test('code after the block closes is code again; a /* inside a string opens nothing', () => {
    expect(ids('a.ts', '/* note\n*/ await sql`select pg_advisory_xact_lock(1)`;')).toEqual([
      'advisory-lock-by-hand',
    ]);
    const glob = "const files = 'src/**/*.ts';\nawait sql`select pg_advisory_xact_lock(1)`;";
    expect(ids('a.ts', glob)).toEqual(['advisory-lock-by-hand']);
  });

  test('an unterminated block runs to the end of the file, and the scan still ends', () => {
    expect(commentBlocks('a.ts', '/* open\nstill open\n').map((block) => block.text)).toEqual([
      'open still open',
    ]);
  });

  // `.` stops at a stray `\r`, so each ` // ` of the line was tried, and read to it, in turn.
  test('a trailing note is comment on a line a stray \\r ends, and found in one pass', () => {
    const lock = 'pg_advisory_xact_lock(1)';
    expect(ids('a.ts', `f(); // never ${lock}\r\r\ng();\r\r\n`)).toEqual([]);
    const started = Bun.nanoseconds();
    commentBlocks('a.ts', `f()${' // a'.repeat(60_000)}\r\r\n`);
    commentBlocks('a.sh', `f${' # a'.repeat(60_000)}\r\r\n`);
    expect((Bun.nanoseconds() - started) / 1e6).toBeLessThan(2_000);
  });

  test('markdown is prose: each paragraph is a block', () => {
    const blocks = commentBlocks('docs/gaps.md', '# Gaps\n\nline a\nline b\n\nline c');
    expect(blocks.map((block) => block.text)).toEqual(['# Gaps', 'line a line b', 'line c']);
  });
});

describe('unit · ssr-until-hole', () => {
  test('the note beside render: ssr is the workaround', () => {
    const text = page("  // 'ssr' until a hole marker ships", 'ssr');
    expect(matchSuperseded('apps/web/app/page.tsx', text, SUPERSEDED_WORKAROUNDS)).toEqual([
      { id: 'ssr-until-hole', at: 'apps/web/app/page.tsx:4' },
    ]);
  });

  test('a note wrapped over two lines still names it', () => {
    expect(ids('p.tsx', page('  // waits until a hole\n  // marker ships', 'ssr'))).toEqual([
      'ssr-until-hole',
    ]);
  });

  test('the same note on a stream page is history, not a workaround', () => {
    expect(ids('p.tsx', page('  // was ssr until a hole marker shipped', 'stream'))).toEqual([]);
  });

  test('an ordinary ssr page is never a hit: the note is what names the workaround', () => {
    expect(ids('p.tsx', page('  // per-request: the rows are the actor’s', 'ssr'))).toEqual([]);
  });

  test("a note quoting render: 'ssr' is not the page declaring it", () => {
    const text = "// no hole marker yet, so pages say render: 'ssr'\nexport const a = 1;";
    expect(ids('p.tsx', text)).toEqual([]);
  });

  test('prose quoting the workaround is not holding it: markdown has no page to declare', () => {
    const text = 'Apps keep `render: \'ssr\'` "until a hole marker ships".';
    expect(ids('docs/notes.md', text)).toEqual([]);
  });

  test('a trailing comment on the declaration line counts', () => {
    const text = "defineRoute({\n  render: 'ssr', // until a hole marker ships\n});";
    expect(ids('p.tsx', text)).toEqual(['ssr-until-hole']);
  });
});

describe('unit · token-unimplemented', () => {
  test('a header saying x token is unimplemented', () => {
    const text = '// Mints a CLI key by hand: `x token` is unimplemented.\nexport const a = 1;';
    expect(ids('apps/web/app/keys/mint.ts', text)).toEqual(['token-unimplemented']);
  });

  test('a note that uses x token is not one', () => {
    expect(ids('a.ts', '// x token create mints the key this reads\nexport const a = 1;')).toEqual(
      [],
    );
  });

  test('x token grant is still planned: a note saying so is true, not a workaround', () => {
    const text =
      '// Not `x token grant`: that command is planned and exits X_NOT_IMPLEMENTED.\nf();';
    expect(ids('a.test.ts', text)).toEqual([]);
  });

  test('the last x token before the verb decides, and a long note is read in one pass', () => {
    const note = (text: string) => ids('a.ts', `// ${text}\nf();`);
    expect(note('Run x token first; today x token create exits X_NOT_IMPLEMENTED')).toEqual([
      'token-unimplemented',
    ]);
    expect(note('Mint with x token create, for x token grant exits X_NOT_IMPLEMENTED')).toEqual([]);
    const started = Bun.nanoseconds();
    expect(note('x token '.repeat(40_000))).toEqual([]);
    expect((Bun.nanoseconds() - started) / 1e6).toBeLessThan(2_000);
  });

  test('history in the past tense is not a workaround', () => {
    const text = '- `x token create` and `x config show` ship (they exited `X_NOT_IMPLEMENTED`).';
    expect(ids('docs/changelog/31.17.0.md', text)).toEqual([]);
  });

  test('code is never read: only the comment names a workaround', () => {
    expect(ids('a.ts', "const note = 'x token is not implemented';")).toEqual([]);
  });
});

describe('unit · verify-no-only', () => {
  test('a gaps line saying the gate has no --only', () => {
    expect(ids('docs/gaps.md', '- the gate has no `--only`, so CI runs all of it')).toEqual([
      'verify-no-only',
    ]);
  });

  test('a fixture that carries no --only is not a claim about the gate', () => {
    const text =
      '// `verify` declares no flags here, so the fixture carries no `--only` either.\nf();';
    expect(ids('a.test.ts', text)).toEqual([]);
  });

  test('a line using --only is not one', () => {
    expect(ids('docs/ci.md', 'CI runs `x verify --only lint`, with no network')).toEqual([]);
  });
});

describe('unit · dev-no-tls', () => {
  test('a terminator whose header says x dev has no TLS', () => {
    const text = '// x dev has no TLS, so this terminates https for the tablet.\nBun.serve({});';
    expect(ids('bin/serve-https.ts', text)).toEqual(['dev-no-tls']);
  });

  test('x dev cannot serve https on the LAN: the terminator it stood in for', () => {
    const text = '// x dev cannot serve https on the LAN, so this terminates TLS.\nBun.serve({});';
    expect(ids('bin/serve-https.ts', text)).toEqual(['dev-no-tls']);
  });

  test('a true statement about production, a sentence after x dev, is not one', () => {
    const text =
      'Start it with `x dev`. In production the container does not terminate TLS itself: put Caddy in front.';
    expect(ids('README.md', text)).toEqual([]);
  });

  test('a negation is a whole word: casino https is not one', () => {
    expect(ids('a.ts', '// x dev serves the casino https page\nf();')).toEqual([]);
  });

  test('a note using x dev --tls is not one', () => {
    expect(ids('a.ts', '// x dev --tls serves this over https\nexport const a = 1;')).toEqual([]);
  });
});
