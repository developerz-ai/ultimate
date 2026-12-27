// Every place this repository tells somebody, or a workflow, to run one of its scripts with a flag:
// the call, and the flags it hands over. A script refuses a flag it does not read
// (`script-argv.ts`), so a page or a workflow that names one is a command that cannot run.

import { PIN_EDIT_FLAGS } from './pin-edit-main';
import { RATCHET_FLAGS } from './ratchet';
import { usageOf } from './script-usage';

export interface ScriptCall {
  /** Repo-relative: `scripts/verify.ts`. */
  readonly script: string;
  readonly flags: readonly string[];
}

/**
 * `bun run`, bun's own flags allowed, then a script by path or by its `package.json` name, then its
 * arguments: a `[usage | group]`, a quoted or `<named>` value, a word. A dash that is punctuation, or
 * a word closed by a comma, ends the command: what follows is the sentence it stands in.
 */
const CALL =
  /\bbun(?: --[\w-]+(?: \.\/\S+)?)* run (?<what>(?:\.\/)?scripts\/[\w/.-]+\.ts|[a-z][\w:-]*)(?<rest>(?:(?:[ \t]|\\\n)+(?:\[[^\]\n]*\]|"[^"\n]*"|'[^'\n]*'|<[^>\n]*>|[^\s`'"|;&)<>#[—]*[^\s`'"|;&)<>#[,—](?![^\s`'"|;&)<>#[—])))*)/g;

/** The script a `package.json` line runs, with the flags the line itself passes. */
export function namedScripts(
  scripts: Readonly<Record<string, string>>,
): ReadonlyMap<string, ScriptCall> {
  const named = new Map<string, ScriptCall>();
  for (const [name, line] of Object.entries(scripts)) {
    const own = line.replace('./scripts/lib/guard-preload.ts ', '');
    const match = /\b(scripts\/[\w/.-]+\.ts)(.*)$/.exec(own);
    if (match !== null) named.set(name, { script: match[1] ?? '', flags: flagsIn(match[2] ?? '') });
  }
  return named;
}

/** Not those inside a quoted value: `"$(gh pr view --jq .number)"` is another command's. */
const flagsIn = (text: string): readonly string[] =>
  [...text.replace(/"[^"\n]*"|'[^'\n]*'/g, '').matchAll(/(?:^|[\s[|(])--([a-z][\w-]*)/g)].map(
    (match) => match[1] ?? '',
  );

/** The calls in `text` that hand a script at least one flag. */
export function scriptCalls(
  text: string,
  named: ReadonlyMap<string, ScriptCall> = new Map(),
): readonly ScriptCall[] {
  const calls: ScriptCall[] = [];
  for (const { groups } of text.matchAll(CALL)) {
    const what = (groups?.['what'] ?? '').replace(/^\.\//, '');
    const short = named.get(what);
    const script = short?.script ?? what;
    const flags = [...(short?.flags ?? []), ...flagsIn(groups?.['rest'] ?? '')];
    if (script.startsWith('scripts/') && flags.length > 0) calls.push({ script, flags });
  }
  return calls;
}

/** The flags `source` takes: those it reads, those it declares, and a ratchet's shared three. */
export function takenFlags(source: string): ReadonlySet<string> {
  const declared = [...source.matchAll(/\bnames: \[([^\]]*)\]/g)].flatMap((match) =>
    [...(match[1] ?? '').matchAll(/'([\w-]+)'/g)].map((name) => name[1] ?? ''),
  );
  const ratchet = /\bratchetMain\(/.test(source)
    ? RATCHET_FLAGS.names
    : /\bratchetPinMain\(/.test(source)
      ? PIN_EDIT_FLAGS.names
      : [];
  const read = usageOf(source).flags.map((flag) => flag.name);
  return new Set(['json', 'help', ...read, ...declared, ...ratchet]);
}
