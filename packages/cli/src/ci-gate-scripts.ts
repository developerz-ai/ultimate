// What the shell text of a workflow's step runs, through the app's own scripts: whether it starts a
// gate that matters, and what ran before it. Each script is read once and what it leads to is kept,
// so scripts that call each other cost their own length and never the number of ways through them.

/** What was seen among some commands. */
export interface Ran {
  readonly git: boolean;
  /**
   * A `git fetch`, a pull, or the base named by hand. Apart from `git`, as the two words may stand
   * apart: `x new`'s own step calls git through a function of its own (`authed fetch`).
   */
  readonly fetches: boolean;
  /** A line that names a folder of its own, which may be any; `cd .` names the one it is in. */
  readonly moves: boolean;
}

export interface CommandsRead {
  readonly all: Ran;
  /** What ran before the first gate that matters. Absent: there is none. */
  readonly gate?: Ran;
}

/** A script, whose last command takes what the script is handed. */
interface ScriptRead extends CommandsRead {
  /** The gate that command starts, by the arguments it has so far. */
  readonly last?: { readonly args: string; readonly before: Ran };
}

/**
 * A fetch of tags by their names and of nothing else: it brings no base and no more history. One
 * that names no ref brings the branches as well, one may be stored as a branch (`tag:refs/remotes/…`),
 * and what a depth reaches is left in doubt.
 */
const TAGS_ALONE =
  /\sfetch(?:\s+(?:--depth=1|-[fnpqtv]+|--(?:force|no-tags|prune|quiet|tags)))*\s+[\w.-]+(?:\s+(?:tag\s+\S+|["']?\+?refs\/tags\/[^\s:]+(?::(?:refs\/tags\/\S+|["']?))?))+\s*$/;

const NOTHING: Ran = { git: false, fetches: false, moves: false };
const seen = (commands: string): Ran => ({
  git: /\bgit\b/.test(commands),
  fetches:
    /(?:^|\s)(?:fetch|pull)(?=\s|$)|\bupdate-ref\s/.test(commands) &&
    !/\s--dry-run\b/.test(commands) &&
    !TAGS_ALONE.test(commands),
  moves: /(?:^|[\s;&|(])cd\s(?!\s*(["']?)\.\/?\1\s*$)|\s-C\s|--git-dir\b|\bGIT_DIR=/.test(commands),
});
const both = (one: Ran, other: Ran): Ran => ({
  git: one.git || other.git,
  fetches: one.fetches || other.fetches,
  moves: one.moves || other.moves,
});

/** `x verify`, however the binary is reached, or a script by its name. */
const CALL =
  /(?:^|[\s("'/])(?:(?:x|@ultimat3\/cli)\s+(?:--\s+)?verify(?![\w-])|bun\s+(?:run\s+)?(?!x\s+(?:--\s+)?verify)([\w:.-]+))/g;

/** What a line prints is no command, unless a command in it writes that. */
const PRINTS =
  /(^|[\n;&|({]|\b(?:then|do|else)\s)[^\S\n]*(echo|printf)\s(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\n;&|'"])*/g;

/** What a separator stands in without being one: a backslash, quotes, a comment. */
const WORDS = /\\(?:\r?\n|[\s\S])|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|(?<!\S)#[^\n]*/g;
/**
 * Such a word, with a blank for each separator in it. Commands in quotes (`sh -c`) keep theirs, and
 * a line that goes on is joined.
 */
const plain = (word: string): string => {
  if (word.startsWith('#')) return '\n';
  if (/^\\\r?\n/.test(word)) return ' ';
  return word.search(CALL) === -1 ? word.replace(/[\r\n;&|]/g, ' ') : word;
};

/**
 * Shell text, a command each. A comment ends its command, and one that prints stays without its
 * words: either may be the last, which is what a script is handed goes to.
 */
const commandsOf = (run: string): readonly string[] =>
  run
    .replace(WORDS, plain)
    .replace(PRINTS, (all, head: string, word: string) =>
      /\$\(|`/.test(all) ? all : `${head}${word}`,
    )
    .split(/[\n;&|]/);

/** The gate itself, read as a script of one command. */
const STARTS_GATE: ScriptRead = { all: NOTHING, last: { args: '', before: NOTHING } };

/** Reads commands in the order they run. `matters` is asked of the arguments a gate ends up with. */
export function commandReader(
  scripts: Readonly<Record<string, string>>,
  matters: (args: string) => boolean,
): (run: string) => CommandsRead {
  const known = new Map<string, ScriptRead>();
  const script = (name: string): ScriptRead => {
    const kept = known.get(name);
    if (kept !== undefined) return kept;
    // For a script that calls itself: it adds nothing to what it already did.
    known.set(name, { all: NOTHING });
    const found = read(scripts[name] ?? '');
    known.set(name, found);
    return found;
  };
  /** `found` with nothing more to hand its last command. */
  const settled = ({ all, gate, last }: ScriptRead): CommandsRead => {
    const first = gate ?? (last !== undefined && matters(last.args) ? last.before : undefined);
    return { all, ...(first === undefined ? {} : { gate: first }) };
  };
  const read = (run: string): ScriptRead => {
    let so: ScriptRead = { all: NOTHING };
    for (const command of commandsOf(run)) {
      // bun writes what a script is handed behind its whole text: only the last command takes it.
      so = settled(so);
      const calls = [...command.matchAll(CALL)].filter(
        ([, name]) => name === undefined || Object.hasOwn(scripts, name),
      );
      let from = 0;
      for (const [nth, { index, 0: call, 1: name }] of calls.entries()) {
        const own = name === undefined ? STARTS_GATE : script(name);
        const args = command.slice(index + call.length, calls[nth + 1]?.index);
        const { all, gate } = settled(so);
        const before = both(all, seen(command.slice(from, index)));
        const first = gate ?? (own.gate && both(before, own.gate));
        const last = own.last && {
          args: `${own.last.args} ${args}`,
          before: both(before, own.last.before),
        };
        so = {
          all: both(before, own.all),
          ...(first === undefined ? {} : { gate: first }),
          ...(last === undefined ? {} : { last }),
        };
        from = index;
      }
      so = { ...so, all: both(so.all, seen(command.slice(from))) };
    }
    return so;
  };
  return (run) => settled(read(run));
}
