// Under `pipefail` a reader that exits after its first line (`head`) kills a writer still writing
// with SIGPIPE, and the step fails with 141 on whichever run the timing lands. This reads a step's
// shell for that pipe: single-quoted text and comments are not commands, and a pipeline may
// continue on the next line after its `|` or a trailing `\`.

/**
 * A single-quoted span, blanked to a space: text, never a pipeline. A double-quoted one is read as
 * code, since a command substitution inside it (`"$(a | head -1)"`) may hold quotes of its own.
 */
const SINGLE_QUOTED = /'[^']*'/g;
/** A comment, at a line's start or after whitespace (`$#` and `a#b` are not comments). */
const COMMENT = /(^|\s)#.*$/;
/** A single `|` (never `||`) and then `head`, as a command. */
const INTO_HEAD = /(?<!\|)\|(?!\|)\s*head\b/;

/** Whether `script` pipes into `head` anywhere it runs. */
export function pipesIntoHead(script: string): boolean {
  const code = script
    .split('\n')
    .map((line) => line.replace(SINGLE_QUOTED, ' ').replace(COMMENT, '$1'))
    .join('\n')
    .replace(/\\\n/g, ' ')
    .replace(/\|[ \t]*\n/g, '| ');
  return INTO_HEAD.test(code);
}

/** Every `run:` script in a parsed workflow or composite action, wherever its step sits. */
export function runScripts(node: unknown): readonly string[] {
  if (Array.isArray(node)) return node.flatMap(runScripts);
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === 'run' && typeof value === 'string' ? [value] : runScripts(value),
  );
}
