// Where a codemod places new rows in an app's agent brief: read as markdown tables, not as one row's
// words — apps reword their rows. Above the `X_FILE_TOO_LONG` row of a 3-column `| … | Refused by |`
// table (where `x new` puts it), else after the last row of the largest such table, else nowhere.

/** An insert `editAgentsDocRow` can apply: `from` stands exactly once in the brief. */
export interface RowPlacement {
  readonly from: string;
  readonly to: string;
}

interface TableLine {
  readonly text: string;
  /** Whether a newline follows it: the file's last line may have none. */
  readonly ended: boolean;
}

/** A GFM delimiter row: `:?-+:?` cells, outer pipes optional. */
const SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
/** A fenced code block's opener: three or more backticks (an info string with none) or tildes. */
const OPENER = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;
/** Its closer: the run alone on its line, trailing whitespace only — `~~~md` inside one is code. */
const CLOSER = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
/**
 * A line opening another block, which ends a table (GFM): a quote, a heading, a list item (a fence
 * is code already). Never a header either: unquoted, unindented rows would land outside that block.
 */
const BLOCK_START = /^ {0,3}(?:>|#{1,6}(?:[ \t]|$)|[-+*][ \t]|\d{1,9}[.)][ \t])/;
const ANCHOR = '`X_FILE_TOO_LONG`';

/** A row's cells, `\|` kept inside its cell; outer pipes optional. */
const cellsOf = (line: string): readonly string[] =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());

const hasPipe = (line: string): boolean => /(?<!\\)\|/.test(line);

/** Leading columns, a tab to the next multiple of four: four or more is an indented code block. */
function indentOf(line: string): number {
  let columns = 0;
  for (const char of line) {
    if (char === ' ') columns += 1;
    else if (char === '\t') columns += 4 - (columns % 4);
    else break;
  }
  return columns;
}

/**
 * Whether a line can sit in a table at the top level: a line indented four columns is code (or a
 * list's continuation, where unindented rows would end the list), and another block's opener ends it.
 */
const tableLine = (line: string): boolean =>
  hasPipe(line) && indentOf(line) < 4 && !BLOCK_START.test(line);

/** Whether each line sits in a fenced code block (its fence lines included): an example, no table. */
function fencedLines(lines: readonly string[]): readonly boolean[] {
  let open: string | undefined;
  return lines.map((line) => {
    if (open === undefined) {
      const opener = OPENER.exec(line);
      open = opener?.[1] ?? opener?.[2];
      return open !== undefined;
    }
    // Closed by the same character, at least as long; an unclosed fence runs to the end.
    const fence = CLOSER.exec(line)?.[1];
    if (fence !== undefined && fence[0] === open[0] && fence.length >= open.length)
      open = undefined;
    return true;
  });
}

/**
 * Every markdown table's body rows, as GFM reads one: a header line, a delimiter row with as many
 * cells, then the lines holding a pipe after them up to another block's start. Nothing in code.
 */
function tables(text: string): readonly { header: string; rows: readonly TableLine[] }[] {
  const lines = text.split('\n');
  const fenced = fencedLines(lines);
  const prose = (at: number): string | undefined => (fenced[at] === true ? undefined : lines[at]);
  const found: { header: string; rows: TableLine[] }[] = [];
  let index = 0;
  while (index < lines.length) {
    const header = prose(index);
    const separator = prose(index + 1);
    if (
      header === undefined ||
      separator === undefined ||
      !tableLine(header) ||
      !SEPARATOR.test(separator) ||
      cellsOf(separator).length !== cellsOf(header).length
    ) {
      index += 1;
      continue;
    }
    const rows: TableLine[] = [];
    let next = index + 2;
    for (let row = prose(next); row !== undefined && tableLine(row); row = prose(next)) {
      rows.push({ text: row, ended: next < lines.length - 1 });
      next += 1;
    }
    found.push({ header, rows });
    // Forward only, past the whole table: never re-read a row as a header.
    index = next;
  }
  return found;
}

const isConventions = (header: string): boolean => {
  const cells = cellsOf(header);
  return cells.length === 3 && cells[2] === 'Refused by';
};

/** Every body row of every table in `text`, as GFM reads them: what a brief's tables say. */
export const tableRows = (text: string): readonly string[] =>
  tables(text).flatMap((table) => table.rows.map((row) => row.text));

/** Whether `text` holds a 3-column `| … | Refused by |` table: a placement can only be ambiguous. */
export const hasConventionsTable = (text: string): boolean =>
  tables(text).some((table) => isConventions(table.header));

/** Whether one of those tables has a body row: with none, there is no row to place new ones by. */
export const hasConventionsRows = (text: string): boolean =>
  tables(text).some((table) => isConventions(table.header) && table.rows.length > 0);

const once = (text: string, part: string): boolean => text.split(part).length === 2;

/** `rows` (newline-joined, no trailing newline) placed in `text`, or `undefined` when nowhere fits. */
export function placeRows(text: string, rows: string): RowPlacement | undefined {
  const conventions = tables(text).filter((table) => isConventions(table.header));
  for (const table of conventions) {
    const anchor = table.rows.find((row) => (cellsOf(row.text)[2] ?? '').includes(ANCHOR));
    if (anchor === undefined) continue;
    const from = anchor.ended ? `${anchor.text}\n` : anchor.text;
    if (once(text, from)) return { from, to: `${rows}\n${from}` };
  }
  const largest = conventions.reduce<(typeof conventions)[number] | undefined>(
    (best, table) => (best === undefined || table.rows.length > best.rows.length ? table : best),
    undefined,
  );
  const last = largest?.rows.at(-1);
  if (last === undefined) return undefined;
  const from = last.ended ? `${last.text}\n` : last.text;
  if (!once(text, from)) return undefined;
  return { from, to: last.ended ? `${from}${rows}\n` : `${from}\n${rows}` };
}
