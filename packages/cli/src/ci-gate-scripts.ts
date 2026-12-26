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
  /** A line that names a folder of its own, which may be any. */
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

const NOTHING: Ran = { git: false, fetches: false, moves: false };
const seen = (commands: string): Ran => ({
  git: /\bgit\b/.test(commands),
  fetches: /(?:^|\s)(?:fetch|pull)(?=\s|$)|\bupdate-ref\s/.test(commands),
  moves: /(?:^|[\s;&|(])cd\s|\s-C\s|--git-dir\b|\bGIT_DIR=/.test(commands),
});
const both = (one: Ran, other: Ran): Ran => ({
  git: one.git || other.git,
  fetches: one.fetches || other.fetches,
  moves: one.moves || other.moves,
});

/** What a line prints is no command, unless a command in it writes that. */
const PRINTS =
  /(^|[\n;&|({]|\b(?:then|do|else)\s)\s*(?:echo|printf)\s(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\n;&|'"])*/g;

/** Shell text as commands: continued lines joined, comments and printed text out. */
const shell = (run: string): string =>
  run
    .replace(/\\\r?\n/g, ' ')
    .replace(/(^|\s)#[^\n]*/g, '$1')
    .replace(PRINTS, (all, head: string) => (/\$\(|`/.test(all) ? all : head))
    .trimEnd();

/** `x verify`, however the binary is reached, or a script by its name; and what it is handed. */
const CALL =
  /(?:^|[\s;&|("'/])(?:(?:x|@ultimat3\/cli)\s+(?:--\s+)?verify(?![\w-])|bun\s+(?:run\s+)?(?!x\s+(?:--\s+)?verify)([\w:.-]+))(?=([^\n;&|]*))/g;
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
    const commands = shell(run);
    let so: ScriptRead = { all: NOTHING };
    let from = 0;
    let end = 0;
    for (const { index, 0: call, 1: name, 2: args = '' } of commands.matchAll(CALL)) {
      if (name !== undefined && !Object.hasOwn(scripts, name)) continue;
      const own = name === undefined ? STARTS_GATE : script(name);
      const { all, gate } = settled(so);
      const before = both(all, seen(commands.slice(from, index)));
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
      [from, end] = [index, index + call.length + args.length];
    }
    // bun writes what a script is handed behind its whole text: only the last command takes it.
    const kept = end === commands.length ? so : settled(so);
    return { ...kept, all: both(so.all, seen(commands.slice(from))) };
  };
  return (run) => settled(read(run));
}
