// What `tsc --pretty false` printed, read into the errors it holds: where each one is, and what it
// says in one line. `verify-typecheck.ts` counts them and quotes the first in its finding.

export interface TypeError {
  /** `apps/web/a.ts`, absent for an error about the project (`error TS5083: Cannot read file …`). */
  readonly file: string | undefined;
  readonly line: string | undefined;
  /** `2345`, as tsc numbers it. */
  readonly code: string;
  /** The compiler's own words, cut to a terminal line: the types it spells out are in the output. */
  readonly text: string;
}

const HEAD = /^(?:(.+?)\((\d+),\d+\): )?error TS(\d+): (.*)$/;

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
    const [, file, line, code = '', head = ''] = open.head;
    errors.push({ file, line, code, text: textOf(code, head.trim(), open.under) });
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

/**
 * The key a `t()` call was given and no catalog has: a dotted literal refused by a union of dotted
 * literals, which is how `TranslationKey` prints. A guess about one string, so what is printed for
 * it (`x i18n check`) only looks.
 */
const MISSING_KEY =
  /^Argument of type '"([\w-]+(?:\.[\w-]+)+)"' is not assignable to parameter of type '"[\w-]+\.[\w.-]+"/;

export const missingKeyIn = (error: TypeError): string | undefined =>
  error.code === '2345' ? MISSING_KEY.exec(error.text)?.[1] : undefined;
