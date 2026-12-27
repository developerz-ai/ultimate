// What `tsc --pretty false` printed, read into the errors it holds: where each one is, and what it
// says in one line. `verify-typecheck.ts` counts them and quotes the first in its finding.

import { APP_KEY_SHAPES } from './i18n-app-key-shapes';

export interface TypeError {
  /** `apps/web/a.ts`, absent for an error about the project (`error TS5083: Cannot read file …`). */
  readonly file: string | undefined;
  readonly line: string | undefined;
  /** Counted from 1 in UTF-16 units, as `line` is in lines. */
  readonly column: string | undefined;
  /** `2345`, as tsc numbers it. */
  readonly code: string;
  /** The compiler's own words, cut to a terminal line: the types it spells out are in the output. */
  readonly text: string;
  /** Its first line, uncut: a long key stands in it whole. */
  readonly said: string;
}

const HEAD = /^(?:(.+?)\((\d+),(\d+)\): )?error TS(\d+): (.*)$/;

/** "No overload matches this call": the reason is in the last line under it, never in this one. */
const NO_OVERLOAD = '2769';

const MOST = 220;
const cut = (text: string, most: number): string =>
  text.length <= most ? text : `${text.slice(0, most)}…`;

/**
 * An error's lines as one: what does not fit, then the innermost reason, which tsc prints last and
 * deepest. Each half is cut on its own, so a long type in the first never costs the second.
 */
const textOf = (code: string, head: string, under: readonly string[]): string => {
  const reason = under.at(-1)?.trim();
  if (reason === undefined) return cut(head, MOST);
  if (code === NO_OVERLOAD) return cut(reason, MOST);
  return `${cut(head, MOST / 2)} ${cut(reason, MOST / 2)}`;
};

/** Every error in `output`, in the order tsc printed them. Its other lines are nobody's. */
export function typeErrorsIn(output: string): readonly TypeError[] {
  const errors: TypeError[] = [];
  let open: { readonly head: RegExpExecArray; readonly under: string[] } | undefined;
  const close = (): void => {
    if (open === undefined) return;
    const [, file, line, column, code = '', head = ''] = open.head;
    const said = head.trim();
    errors.push({ file, line, column, code, said, text: textOf(code, said, open.under) });
    open = undefined;
  };
  for (const line of output.split(/\r?\n/)) {
    const head = HEAD.exec(line);
    if (head !== null) {
      close();
      open = { head, under: [] };
    } else if (open !== undefined && /^\s+\S/.test(line)) open.under.push(line);
    else close();
  }
  close();
  return errors;
}

/** A dotted literal refused by a union of dotted literals, which is how `TranslationKey` prints. */
const MISSING_KEY =
  /^Argument of type '"([\w-]+(?:\.[\w-]+)+)"' is not assignable to parameter of type '"[\w-]+\.[\w.-]+"/;

/**
 * The end of a text that opens a call which looks a key up: the callees `x i18n check` reads, where
 * it reads them. `db.t(` ends in one and is none, and of a `ctx.t(` that command says nothing.
 */
const LOOKUP = new RegExp(
  `(?<![\\w$.])(?:${APP_KEY_SHAPES.callees.map((one) => RegExp.escape(one)).join('|')})\\(\\s*$`,
);

/**
 * The key a `t()` call was given and no catalog has. `db.primary` for `db.replica` is refused in the
 * same words, so the call itself is read: `sourceOf` answers the file the error is in, or nothing
 * where it cannot be had, and is asked for an error in those words alone.
 */
export function missingKeyIn(
  error: TypeError,
  sourceOf: (file: string) => string | undefined,
): string | undefined {
  const key = error.code === '2345' ? MISSING_KEY.exec(error.said)?.[1] : undefined;
  const source = key === undefined || error.file === undefined ? undefined : sourceOf(error.file);
  if (source === undefined) return undefined;
  const at = Number(error.line) - 1;
  const lines = source.split('\n').slice(0, at + 1);
  const before = [...lines.slice(0, at), (lines[at] ?? '').slice(0, Number(error.column) - 1)];
  return LOOKUP.test(before.join('\n')) ? key : undefined;
}
