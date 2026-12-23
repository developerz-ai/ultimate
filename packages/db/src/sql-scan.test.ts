// The block-comment rule `sql-scan.ts` exports for a second reader (`@ultimat3/mcp`'s read-only
// check): Postgres NESTS `/* */`, and a comment that never closes is reported, never guessed.
import { describe, expect, test } from 'bun:test';
import { destructiveStatements } from './destructive';
import { dollarTagAt, endOfBlockComment, noiseAt } from './sql-scan';
import { statementsOf } from './statement-split';

describe('endOfBlockComment', () => {
  test('a nested comment closes at its OUTER terminator, not the first one', () => {
    const sql = "select /* /* */ ' */ pg_advisory_lock(42) --'";
    expect(sql.slice(endOfBlockComment(sql, 7) ?? -1)).toBe(" pg_advisory_lock(42) --'");
  });

  test('a flat comment closes at its terminator', () => {
    expect(endOfBlockComment('/* a */ b', 0)).toBe(7);
  });

  test('a comment that never closes its outer level is null, not the end of the text', () => {
    expect(endOfBlockComment('select 1 /* /* */ ; delete from members', 9)).toBeNull();
    expect(endOfBlockComment('/* a', 0)).toBeNull();
  });

  test('the lexer reads the same span: an unclosed comment runs to the end of the script', () => {
    expect(noiseAt('/* /* */ x */ y', 0)).toEqual({ kind: 'block-comment', end: 13 });
    expect(noiseAt('/* /* */ x', 0)).toEqual({ kind: 'block-comment', end: 10 });
  });
});

// Read against Postgres 17 (UTF8): a tag and the identifier a `$` may continue both take any
// non-ASCII character, as the lexer's `dolq_start`/`ident_start` do — and `$1` before a tag is a
// parameter, so the tag after it still opens a body.
describe('dollarTagAt — the tag grammar Postgres lexes', () => {
  test('a non-ASCII tag opens a body', () => {
    expect(dollarTagAt("select $é$ it's $é$", 7)).toBe('$é$');
    expect(dollarTagAt('$_é1$ q $_é1$', 0)).toBe('$_é1$');
  });

  test('a $ glued to a non-ASCII identifier continues it: `é$x$` is one name', () => {
    expect(dollarTagAt('select 1 as é$x$, 2', 13)).toBeNull();
  });

  test('a tag after a bound parameter still opens a body', () => {
    expect(dollarTagAt('select $1$tag$ x $tag$', 9)).toBe('$tag$');
  });

  test('a tag never starts with a digit', () => {
    expect(dollarTagAt('$1$', 0)).toBeNull();
  });

  // Each answer may begin where the last long name's did, so it must not depend on what was asked
  // before: in order, backwards, and with another script in between.
  test('what was asked before changes no answer', () => {
    const long = 'a'.repeat(80);
    const scripts = [
      `${long}$t$ b $t$ ${long}$`,
      `1${long}$t$ $1$t$ x $t$`,
      `$${long}$t$ é${long}$$`,
      `${'$'.repeat(90)}t$ ${long}$u$ $u$`,
    ];
    // A script of its own per question, so nothing is remembered between two of them.
    const alone = scripts.map((script, nth) =>
      Array.from(script, (_, at) =>
        dollarTagAt(`${' '.repeat(nth + at + 1)}${script}`, nth + 2 * at + 1),
      ),
    );
    const asked = scripts.map((script) => Array.from(script, () => null as string | null));
    for (let at = 0; at < 260; at += 1) {
      scripts.forEach((script, nth) => {
        const row = asked[nth];
        if (row !== undefined && at < script.length) row[at] = dollarTagAt(script, at);
      });
    }
    expect(asked).toEqual(alone);
    scripts.forEach((script, nth) => {
      const back = Array.from(script, (_, at) => dollarTagAt(script, script.length - 1 - at));
      expect(back.reverse()).toEqual(alone[nth] ?? []);
    });
  });

  test('a name of a hundred thousand `$` is read once, not once per `$`', () => {
    const script = `a${'$'.repeat(100_000)}`;
    let bodies = 0;
    for (let at = 1; at < script.length; at += 1) if (dollarTagAt(script, at) !== null) bodies += 1;
    expect(bodies).toBe(0);
  }, 5_000);
});

// `E'…'` is an escape string only when the `E` is a token of its own. After ANY identifier
// character — non-ASCII and `$` included, as Postgres's `ident_cont` reads them — it ends the name
// and the `'` opens a standard string, where `\` is data and `'` closes it.
describe('an E prefix glued to an identifier opens no escape string', () => {
  test('after a non-ASCII name, E then a quote is a plain string: the drop is its own statement', () => {
    const script = "select 1 as éE'\\'; drop table posts; --';";
    expect(statementsOf(script)).toHaveLength(2);
    expect(destructiveStatements(script).map((one) => one.kind)).toEqual(['drop-table']);
  });

  test('a $ inside the name ends it the same way', () => {
    expect(statementsOf("select 1 as a$E'\\'; drop table posts; --';")).toHaveLength(2);
  });

  test('a standalone E still opens an escape string, where a backslash escapes the quote', () => {
    expect(statementsOf("select E'\\'; drop table posts; --';")).toHaveLength(1);
  });
});
