// The one-line `@forward` edit that keeps a clashing member out of a barrel, in the clause order
// Sass accepts (`as` · `show`|`hide` · `with`) — or no edit when one line cannot say it safely.

const WITH = /\s+with\s*\(/;

const names = (list: string): string[] =>
  list
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');

/**
 * `forward` with `member` hidden: added to its `hide`, removed from its `show` (the two never
 * share a statement), placed before any `with (…)`. `undefined` when the statement continues past
 * this line, or `show` lists the member alone — the fix then offers the rename instead.
 */
export function forwardEdit(forward: string, member: string): string | undefined {
  const text = forward.trim();
  const split = /^([^;]*?)\s*;(.*)$/.exec(text);
  if (split === null) return undefined;
  const statement = split[1] ?? '';
  const after = split[2] ?? '';
  const at = WITH.exec(statement)?.index ?? statement.length;
  const head = statement.slice(0, at);
  const tail = statement.slice(at);
  const show = /\bshow\s+(.*)$/.exec(head);
  if (show !== null) {
    const kept = names(show[1] ?? '').filter((name) => name !== member);
    if (kept.length === 0) return undefined;
    return `${head.slice(0, show.index)}show ${kept.join(', ')}${tail};${after}`;
  }
  const edited = /\bhide\b/.test(head) ? `${head}, ${member}` : `${head} hide ${member}`;
  return `${edited}${tail};${after}`;
}
