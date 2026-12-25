// The `x` command this process is, for the locks it takes: a refusal that names a pid alone leaves
// the reader to guess, and an `x mcp serve` that holds the checkout is not the `x dev` it was called.

const WORD = /^[a-z][a-z-]*$/;
/** As `commandName` writes it. A lock is a file anybody may edit, and this text is printed. */
const NAMED = /^x(?: [a-z][a-z-]*){1,2}$/;

/** `x mcp serve`: the two words that name a command, never its other arguments. */
export function commandName(argv: readonly string[] = Bun.argv): string | undefined {
  const words = argv.slice(2, 4);
  const end = words.findIndex((word) => !WORD.test(word));
  const named = end === -1 ? words : words.slice(0, end);
  return named.length === 0 ? undefined : `x ${named.join(' ')}`;
}

export const readCommandName = (value: unknown): string | undefined =>
  typeof value === 'string' && NAMED.test(value) ? value : undefined;
