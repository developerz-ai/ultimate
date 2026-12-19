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

const SEPARATOR = /^\s*\|(\s*:?-+:?\s*\|)+\s*$/;
const ANCHOR = '`X_FILE_TOO_LONG`';

/** A row's cells, `\|` kept inside its cell. */
const cellsOf = (line: string): readonly string[] =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());

/** Every markdown table's body rows: a header line, a separator, then the `|` lines after them. */
function tables(text: string): readonly { header: string; rows: readonly TableLine[] }[] {
  const lines = text.split('\n');
  const found: { header: string; rows: TableLine[] }[] = [];
  let index = 0;
  while (index < lines.length) {
    const header = lines[index] ?? '';
    const separator = lines[index + 1];
    if (
      !header.trimStart().startsWith('|') ||
      separator === undefined ||
      !SEPARATOR.test(separator)
    ) {
      index += 1;
      continue;
    }
    const rows: TableLine[] = [];
    let next = index + 2;
    while (next < lines.length && (lines[next] ?? '').trimStart().startsWith('|')) {
      rows.push({ text: lines[next] ?? '', ended: next < lines.length - 1 });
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
