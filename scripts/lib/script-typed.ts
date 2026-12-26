// A script's command line as it was typed: its words and its flags, each once, in order. What a
// refusal hands back is spelled from this and never cut out of the line, so it can say less than was
// typed and never more: a lost `--check` made a corrected command write (`script-typed.test.ts`).

export interface TypedFlag {
  readonly name: string;
  /** `true` for a bare one. */
  readonly value: string | true;
  /** `--name=value`, one word. */
  readonly glued: boolean;
}

export type Typed = TypedFlag | { readonly word: string };

const flagNamed =
  (name: string) =>
  (one: Typed): one is TypedFlag =>
    'name' in one && one.name === name;

/** Every time `name` was typed, in order. */
export const timesOf = (typed: readonly Typed[], name: string): readonly TypedFlag[] =>
  typed.filter(flagNamed(name));

/** `argv` read: a flag takes the word after it, unless that is a flag too. */
export function typedOf(argv: readonly string[]): readonly Typed[] {
  const typed: Typed[] = [];
  for (let at = 0; at < argv.length; at += 1) {
    const word = argv[at] ?? '';
    const next = argv[at + 1];
    const equals = word.indexOf('=');
    if (!word.startsWith('--')) typed.push({ word });
    else if (equals !== -1)
      typed.push({ name: word.slice(2, equals), value: word.slice(equals + 1), glued: true });
    else if (next === undefined || next.startsWith('--'))
      typed.push({ name: word.slice(2), value: true, glued: false });
    else {
      typed.push({ name: word.slice(2), value: next, glued: false });
      at += 1;
    }
  }
  return typed;
}

const spelledFlag = ({ name, value, glued }: TypedFlag): readonly string[] =>
  value === true ? [`--${name}`] : glued ? [`--${name}=${value}`] : [`--${name}`, value];

/** The line again: the words first, so that no bare flag takes one for its value. */
export const spelled = (typed: readonly Typed[]): readonly string[] => [
  ...typed.flatMap((one) => ('word' in one ? [one.word] : [])),
  ...typed.flatMap((one) => ('word' in one ? [] : spelledFlag(one))),
];

/** A value typed to turn a switch off, and one typed to turn it on. */
export const OFF = /^(?:false|0|no|off)$/i;
const ON = /^(?:true|1|yes|on)$/i;

/** `word`: a value that is neither, so a word of the line the bare switch swallowed. */
const said = ({ value }: TypedFlag): 'on' | 'off' | 'word' =>
  value === true || ON.test(value) ? 'on' : OFF.test(value) ? 'off' : 'word';

/**
 * The line with the switch `name` spelled as one: ON is bare, OFF is not there, and a word it
 * swallowed is a word again. None when the line says both, or `--write=<file>`: whichever of them
 * was meant, the other is a different run, and one of the two may write.
 */
export function asSwitch(typed: readonly Typed[], name: string): readonly Typed[] | undefined {
  const all = timesOf(typed, name);
  const off = all.some((one) => said(one) === 'off');
  if (off && all.some((one) => said(one) !== 'off')) return undefined;
  if (all.some((one) => one.glued && said(one) === 'word')) return undefined;
  const rest = typed.flatMap((one): readonly Typed[] =>
    !flagNamed(name)(one) ? [one] : said(one) === 'word' ? [{ word: String(one.value) }] : [],
  );
  return off || all.length === 0 ? rest : [...rest, { name, value: true, glued: false }];
}

/**
 * The line with one of the values `name` was given: the last, which is the one that would have
 * counted. None for a flag that may be a switch and was told two things.
 */
export function keepOne(
  typed: readonly Typed[],
  name: string,
  takesValue: boolean,
): readonly Typed[] | undefined {
  const all = timesOf(typed, name);
  const valued = all.filter((one) => one.value !== true);
  const told = new Set(all.map(said));
  if (!takesValue && (valued.length < all.length || (told.has('on') && told.has('off'))))
    return undefined;
  const kept = valued.at(-1);
  return typed.filter((one) => one === kept || !flagNamed(name)(one));
}

/** The line with every `from` called `to`. */
export const renamed = (typed: readonly Typed[], from: string, to: string): readonly Typed[] =>
  typed.map((one) => (flagNamed(from)(one) ? { ...one, name: to } : one));
