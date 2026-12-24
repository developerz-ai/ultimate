// JSON as the app's own Biome lays it out, so a codemod that adds one key to a file does not turn
// that app's lint red: arrays on one line while they fit, and the file's own indentation. The
// indentation is `line-endings.ts`'s to keep, so a codemod reads and writes two spaces whatever the
// file holds.

/** A JSON text in two spaces, and how to put the file's own indentation back. */
interface Indented {
  readonly text: string;
  readonly restore: (text: string) => string;
}

const STEP = '  ';

/** Each line's indentation counted in `from` and written in `to`; a part-level is left as it is. */
const reindented = (text: string, from: string, to: string): string =>
  text.replace(/^[ \t]+/gm, (blank) => {
    const depth = Math.floor(blank.length / from.length);
    return blank.startsWith(from.repeat(depth))
      ? to.repeat(depth) + blank.slice(from.length * depth)
      : blank;
  });

/**
 * `source`, LF text, with one indent level as two spaces. A JSON string holds no line break, so a
 * line's leading blanks are layout and never data. One whose lines disagree is read as it stands.
 */
export function jsonIndent(path: string, source: string): Indented {
  const same = { text: source, restore: (text: string) => text };
  const unit = /\.jsonc?$/.test(path) ? /\n([ \t]+)\S/.exec(source)?.[1] : undefined;
  if (unit === undefined || unit === STEP) return same;
  const text = reindented(source, unit, STEP);
  const restore = (next: string): string => reindented(next, STEP, unit);
  return restore(text) === source ? { text, restore } : same;
}

/** One value from column `indent`, `used` columns already on its line and maybe a comma after it. */
function layout(value: unknown, indent: string, used: number, width: number): string {
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  const inner = indent + STEP;
  const list = Array.isArray(value);
  const rows = list
    ? value.map((one) => ({ head: '', one: one as unknown }))
    : Object.entries(value).map(([key, one]) => ({ head: `${JSON.stringify(key)}: `, one }));
  if (rows.length === 0) return list ? '[]' : '{}';
  const texts = rows.map(({ head, one }, index) => {
    const comma = index < rows.length - 1 ? 1 : 0;
    return head + layout(one, inner, inner.length + head.length + comma, width);
  });
  const flat = `[${texts.join(', ')}]`;
  // An object is kept one key a line, which is how Biome reads one that opens onto a new line.
  if (list && !flat.includes('\n') && used + flat.length <= width) return flat;
  const [open, close] = list ? '[]' : '{}';
  return `${open}\n${texts.map((text) => inner + text).join(',\n')}\n${indent}${close}`;
}

/** `value` as a whole file, within `width` columns (`appLineWidth`). */
export const printJson = (value: unknown, width: number): string =>
  `${layout(value, '', 0, width)}\n`;
