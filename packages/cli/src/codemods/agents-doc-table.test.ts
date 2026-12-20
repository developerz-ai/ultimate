// Where new rows go in an app's brief: above the `X_FILE_TOO_LONG` row of a 3-column
// `| … | Refused by |` table, else after the last row of the largest such table, else nowhere.

import { describe, expect, test } from 'bun:test';
import { placeRows } from './agents-doc-table';

const HEADER = '| Rule | Detail | Refused by |\n|---|---|---|\n';
const SIZE = '| Size | one file, one job — 500 lines | `X_FILE_TOO_LONG` |\n';
const ROWS = '| New | a | `b` |\n| Newer | c | `d` |';

const apply = (text: string): string | undefined => {
  const placed = placeRows(text, ROWS);
  return placed === undefined ? undefined : text.replace(placed.from, placed.to);
};

describe('unit · placeRows', () => {
  test('above the X_FILE_TOO_LONG row, whatever its words say', () => {
    const brief = `# App\n\n${HEADER}| Colour | tokens | \`raw-colour\` |\n| Size | One file, one job; 400 lines | \`X_FILE_TOO_LONG\` |\n\nAfter.\n`;
    expect(apply(brief)).toBe(
      `# App\n\n${HEADER}| Colour | tokens | \`raw-colour\` |\n${ROWS}\n| Size | One file, one job; 400 lines | \`X_FILE_TOO_LONG\` |\n\nAfter.\n`,
    );
  });

  test('a header of other words is still the table: `| Rule | Convention | Refused by |`', () => {
    const brief = `| Rule | Convention | Refused by |\n|:--|:--|:--|\n${SIZE}`;
    expect(apply(brief)).toBe(
      `| Rule | Convention | Refused by |\n|:--|:--|:--|\n${ROWS}\n${SIZE}`,
    );
  });

  test('the X_FILE_TOO_LONG row of a later table wins over an earlier table`s end', () => {
    const own = `${HEADER}| Wiki | source | nothing |\n`;
    const brief = `${own}\nText.\n\n${HEADER}| Colour | tokens | \`raw-colour\` |\n${SIZE}`;
    expect(apply(brief)).toBe(
      `${own}\nText.\n\n${HEADER}| Colour | tokens | \`raw-colour\` |\n${ROWS}\n${SIZE}`,
    );
  });

  test('no X_FILE_TOO_LONG row: after the last row of the largest conventions table', () => {
    const small = `${HEADER}| Wiki | source | nothing |\n`;
    const large = `${HEADER}| Colour | tokens | \`raw-colour\` |\n| SOLID | one job | review |\n`;
    const brief = `${small}\n${large}\nAfter.\n`;
    expect(apply(brief)).toBe(`${small}\n${large}${ROWS}\n\nAfter.\n`);
  });

  test('a table ending the file with no newline is still placed after', () => {
    const brief = `${HEADER}| Colour | tokens | \`raw-colour\` |`;
    expect(apply(brief)).toBe(`${brief}\n${ROWS}`);
  });

  test('a 2-column `| Rule | Refused by |` table takes no 3-column row', () => {
    expect(
      placeRows('| Rule | Refused by |\n|---|---|\n| Size | `X_FILE_TOO_LONG` |\n', ROWS),
    ).toBe(undefined);
  });

  test('a 3-column table not ending in Refused by is not the conventions table', () => {
    expect(placeRows('| Platform | Where | Why |\n|---|---|---|\n| a | b | c |\n', ROWS)).toBe(
      undefined,
    );
  });

  test('a header with no separator under it is no table', () => {
    expect(
      placeRows('| Rule | Detail | Refused by |\n| Size | x | `X_FILE_TOO_LONG` |\n', ROWS),
    ).toBe(undefined);
  });

  test('an anchor that stands twice falls back to the table`s end, then gives up', () => {
    const twice = `${HEADER}${SIZE}| Colour | tokens | \`raw-colour\` |\n${SIZE}`;
    expect(placeRows(twice, ROWS)).toBe(undefined);
  });

  test('nothing but prose: no placement, and an empty or unterminated table is no crash', () => {
    expect(placeRows('# App\n\nNo tables here.\n', ROWS)).toBe(undefined);
    expect(placeRows('', ROWS)).toBe(undefined);
    expect(placeRows('| Rule | Detail | Refused by |', ROWS)).toBe(undefined);
    expect(placeRows(HEADER, ROWS)).toBe(undefined);
  });

  // Review round 1 (#1793): what is and is not a table, as GFM reads it.
  test('a separator with fewer cells than its header is no table (GFM): no rows in the prose', () => {
    const brief = `| Rule | Detail | Refused by |\n|---|---|\n| Colour | tokens | \`raw-colour\` |\n`;
    expect(placeRows(brief, ROWS)).toBe(undefined);
  });

  test('a table in a fenced example is an example: the real table takes the rows', () => {
    const example = `\`\`\`md\n${HEADER}${SIZE}\`\`\`\n`;
    const real = `${HEADER}| Colour | tokens | \`raw-colour\` |\n`;
    const brief = `${example}\n${real}\nAfter.\n`;
    expect(apply(brief)).toBe(`${example}\n${real}${ROWS}\n\nAfter.\n`);
  });

  test('a tilde fence counts, and an unterminated fence hides the rest', () => {
    const tilde = `~~~\n${HEADER}${SIZE}~~~\n\n${HEADER}| Colour | tokens | \`raw-colour\` |\n`;
    expect(apply(tilde)).toBe(`${tilde}${ROWS}\n`);
    expect(placeRows(`\`\`\`\n${HEADER}${SIZE}`, ROWS)).toBe(undefined);
  });

  test('outer pipes are optional on the separator and the rows, as GFM allows', () => {
    const size = 'Size | one file, one job | `X_FILE_TOO_LONG`\n';
    const brief = `| Rule | Detail | Refused by |\n--- | :---: | ---\nColour | tokens | \`raw-colour\`\n${size}`;
    expect(apply(brief)).toBe(brief.replace(size, `${ROWS}\n${size}`));
  });

  // Review round 2 (#1796): where a fence closes, what code is, where a table ends.
  test('inside a tilde fence, `~~~example` is code, not its closer: the example stays an example', () => {
    const example = `~~~\n~~~example\n${HEADER}${SIZE}~~~\n`;
    const real = `${HEADER}| Colour | tokens | \`raw-colour\` |\n`;
    const brief = `${example}\n${real}`;
    expect(apply(brief)).toBe(`${example}\n${real}${ROWS}\n`);
  });

  test('inside a backtick fence, a ```md opener is code, not its closer', () => {
    const example = `\`\`\`\n\`\`\`md\n${HEADER}${SIZE}\`\`\`\n`;
    const real = `${HEADER}| Colour | tokens | \`raw-colour\` |\n`;
    const brief = `${example}\n${real}`;
    expect(apply(brief)).toBe(`${example}\n${real}${ROWS}\n`);
    // A closer may carry trailing whitespace, and a longer run of the same character.
    const closed = `\`\`\`\n${HEADER}\`\`\`\`  \n\n${real}`;
    expect(apply(closed)).toBe(`${closed}${ROWS}\n`);
    // A backtick run whose info string holds a backtick opens no fence (CommonMark): inline code.
    const inline = `\`\`\`a\`b\n\n${real}`;
    expect(apply(inline)).toBe(`${inline}${ROWS}\n`);
  });

  test('a table indented four spaces is an indented code block: no rows go in it', () => {
    const indent = (text: string): string =>
      text
        .split('\n')
        .map((line) => (line === '' ? line : `    ${line}`))
        .join('\n');
    expect(placeRows(`# App\n\n${indent(`${HEADER}${SIZE}`)}`, ROWS)).toBe(undefined);
    expect(placeRows(`# App\n\n${indent(HEADER)}\t| a | b | \`c\` |\n`, ROWS)).toBe(undefined);
    // An indented header over an unindented delimiter: the header is code, the delimiter prose.
    expect(placeRows(`\n    ${HEADER}${SIZE}`, ROWS)).toBe(undefined);
    // A row indented four columns ends the table: the rows go above it, still inside the table.
    const nested = `${HEADER}| Colour | tokens | \`raw-colour\` |\n`;
    expect(apply(`${nested}    | x | y | z |\n`)).toBe(`${nested}${ROWS}\n    | x | y | z |\n`);
    const real = `${HEADER}| Colour | tokens | \`raw-colour\` |\n`;
    const brief = `${indent(`${HEADER}${SIZE}`)}\n${real}`;
    expect(apply(brief)).toBe(`${brief}${ROWS}\n`);
  });

  test('a `> A | B` quote right under the table starts a quote: the table ends above it', () => {
    const real = `${HEADER}| Colour | tokens | \`raw-colour\` |\n`;
    const brief = `${real}> A | B\n`;
    expect(apply(brief)).toBe(`${real}${ROWS}\n> A | B\n`);
    // So do a heading, a list item and a fence holding a pipe.
    for (const block of ['# A | B', '- A | B', '1. A | B', '```a|b']) {
      expect(apply(`${real}${block}\n`)).toBe(`${real}${ROWS}\n${block}\n`);
    }
  });
});
