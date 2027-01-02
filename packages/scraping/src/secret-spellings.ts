// How one character may be WRITTEN, and so how a secret may stand in a text. Every character is asked
// on its own, so which of them a writer escaped is no question. `secret-search.ts` asks.
//
// Itself · `+` for a space · a byte, `%C3` or `\xC3`, of UTF-8 or of the one-byte pages before it ·
// `%u00E9` · `\u00e9`, `\u{e9}`, `\351`, `\n` and the other controls, `\"`, `\'`, any sign or letter that
// has no meaning there, a line that goes on in the next · `\e9 ` of a style · `&amp;`, `&eacute`, `&#233;`,
// `&#xe9;`, and each of these written so again, whole or in part: what three readers one behind the
// other make of it, a style the last of them.

import { namedReference } from './html-references';

/** What stands at a place of a text, and where the text goes on behind it. */
export interface Said {
  /** Empty only when `cut`, or where a line of a script goes on in the next: see `isNothing`. */
  readonly text: string;
  readonly to: number;
  /** The text ends inside what begins here, or may: it may have been another character. */
  readonly cut?: boolean | undefined;
}

/** An escape that stands for no character. A value goes on behind it. */
export const isNothing = ({ text, cut }: Said): boolean => text === '' && cut !== true;

/** A text after none, one or more readings, asked a character at a time. */
interface Layer {
  /** As it came, without one reading: what holds no escape reads the same in every layer. */
  readonly text: string;
  readonly at: (place: number) => Said;
}

/** What a character's code is asked. At the end of the text it is `NaN`, which is of no kind. */
type Kind = (code: number) => boolean;

const is = (char: string): Kind => {
  const wanted = char.charCodeAt(0);
  return (code) => code === wanted;
};
const [PERCENT, AMPERSAND, BACKSLASH, PLUS] = [37, 38, 92, 43];
/**
 * Who reads escapes, each by its own sign and blind to the others': an address, HTML, a script. A `+`
 * is a space to the last of them alone: an address that is no form leaves it one for the next.
 */
const READERS: readonly Kind[] = [
  (code) => code === PERCENT,
  (code) => code === AMPERSAND,
  (code) => code === BACKSLASH,
];
/** Whether an escape may begin with it. */
export const opens: Kind = (code) =>
  code === PERCENT || code === AMPERSAND || code === BACKSLASH || code === PLUS;
const isDigit: Kind = (code) => code >= 48 && code <= 57;
const isHex: Kind = (code) => isDigit(code) || ((code | 32) >= 97 && (code | 32) <= 102);
const isWord: Kind = (code) => isDigit(code) || ((code | 32) >= 97 && (code | 32) <= 122);
const isOctal: Kind = (code) => code >= 48 && code <= 55;
const isX: Kind = (code) => (code | 32) === 120;
/** Space, tab, line feed, form feed, carriage return: CSS has no other. */
const isBlank: Kind = (code) => code === 32 || (code >= 9 && code <= 13 && code !== 11);
const isLineEnd: Kind = (code) => code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
const [isHash, isSemicolon, isU, isOpenBrace, isCloseBrace] = [
  is('#'),
  is(';'),
  is('u'),
  is('{'),
  is('}'),
];
const TWO_HEX = [isHex, isHex];
const FOUR_HEX = [isHex, isHex, isHex, isHex];
/** One byte as an address writes it, and as a script does. */
const IN_ADDRESS = [is('%'), ...TWO_HEX];
const IN_SCRIPT = [is('\\'), is('x'), ...TWO_HEX];
/** Every letter of JavaScript's that is a control behind a `\`. JSON has all but the last. */
const CONTROLS: ReadonlyMap<string, string> = new Map([
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['v', '\v'],
]);
/** `CounterClockwiseContourIntegral`. */
const LONGEST_NAME = 31;
const WINDOWS_1252 = new TextDecoder('windows-1252');
const windows1252 = (byte: number): string => WINDOWS_1252.decode(Uint8Array.of(byte));

/** The character at `at`, if it is of `kind`. Empty, and `cut`, where the text ends before it is one. */
function one(layer: Layer, at: number, kind: Kind): Said | undefined {
  const { text } = layer;
  if (at < text.length && !opens(text.charCodeAt(at))) {
    return kind(text.charCodeAt(at)) ? { text: text.charAt(at), to: at + 1 } : undefined;
  }
  const said = layer.at(at);
  if (said.text.length === 1 && kind(said.text.charCodeAt(0))) return said;
  return said.cut === true ? { text: '', to: text.length, cut: true } : undefined;
}

/** As many of `kind` as stand there, `most` of them at the most. */
function many(layer: Layer, from: number, kind: Kind, most = Number.POSITIVE_INFINITY): Said {
  const { text } = layer;
  let run = '';
  let to = from;
  for (;;) {
    const start = to;
    while (run.length + to - start < most && kind(text.charCodeAt(to))) to += 1;
    run += text.slice(start, to);
    if (run.length >= most) return { text: run, to };
    const said = one(layer, to, kind);
    if (said === undefined) return { text: run, to };
    if (said.text === '') return { text: run, to, cut: true };
    run += said.text;
    to = said.to;
  }
}

/** One character of each of `kinds`, or nothing. */
function each(layer: Layer, at: number, kinds: readonly Kind[]): Said | undefined {
  let run = '';
  let to = at;
  for (const kind of kinds) {
    const said = one(layer, to, kind);
    if (said === undefined || said.text === '') return said;
    run += said.text;
    to = said.to;
  }
  return { text: run, to };
}

const byteOf = ({ text }: Said): number => Number.parseInt(text.slice(-2), 16);

/**
 * The character whose bytes begin with `first`, and that one byte as a page of before UTF-8 means
 * it. A byte behind it that is none of this character's is left alone: it hid the whole.
 */
function inBytes(layer: Layer, first: Said | undefined, kinds: readonly Kind[]): readonly Said[] {
  if (first === undefined) return [];
  if (first.text === '') return [first];
  const lead = byteOf(first);
  if (lead < 0x80) return [{ text: String.fromCharCode(lead), to: first.to }];
  const older = { text: windows1252(lead), to: first.to };
  const behind = lead < 0xc2 || lead > 0xf4 ? 0 : lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : 3;
  let point = lead & (0x3f >> behind);
  let to = first.to;
  for (let read = 0; read < behind; read += 1) {
    const next = each(layer, to, kinds);
    if (next?.text === '') return [next, older];
    if (next === undefined || byteOf(next) >> 6 !== 0b10) return [older];
    point = (point << 6) | (byteOf(next) & 0x3f);
    to = next.to;
  }
  if (behind === 0 || point > 0x10_ffff) return [older];
  return [{ text: String.fromCodePoint(point), to }, older];
}

/** One UTF-16 unit in four hex digits. */
const inUnit = (layer: Layer, at: number): readonly Said[] => {
  const digits = each(layer, at, FOUR_HEX);
  if (digits === undefined || digits.text === '') return digits === undefined ? [] : [digits];
  return [{ text: String.fromCharCode(Number.parseInt(digits.text, 16)), to: digits.to }];
};

/** `&#233;` and `&#xe9;` behind the `#`, the `;` there or not. */
function numbered(layer: Layer, at: number): readonly Said[] {
  const mark = one(layer, at, isX);
  const isSixteen = mark !== undefined && mark.text !== '';
  const digits = many(layer, isSixteen ? mark.to : at, isSixteen ? isHex : isDigit);
  const point = Number.parseInt(digits.text, isSixteen ? 16 : 10);
  if (!(point > 0 && point <= 0x10_ffff)) {
    return digits.cut === true ? [{ text: '', to: digits.to, cut: true }] : [];
  }
  const end = one(layer, digits.to, isSemicolon);
  // A surrogate is no character to HTML, and half of one to the script that wrote it.
  const text = point >= 0x80 && point <= 0x9f ? windows1252(point) : String.fromCodePoint(point);
  return [{ text, to: end?.to ?? digits.to, cut: digits.cut }];
}

/** What is behind a `&`: HTML takes some names with no `;` as well. */
function inHtml(layer: Layer, at: number): readonly Said[] {
  const sign = one(layer, at, isHash);
  if (sign !== undefined) return sign.text === '' ? [sign] : numbered(layer, sign.to);
  const name = many(layer, at, isWord, LONGEST_NAME + 1);
  const end = one(layer, name.to, isSemicolon);
  const known = namedReference(name.text, end !== undefined && end.text !== '');
  if (known === undefined) return name.cut === true ? [{ text: '', to: name.to, cut: true }] : [];
  const whole = end !== undefined && known.took > name.text.length;
  const { to } = whole ? end : many(layer, at, isWord, known.took);
  return [{ text: known.text, to, cut: name.cut }];
}

/** `\0`, `\47`, `\351`: up to three digits, and no more than a byte holds. */
function inOctal(layer: Layer, at: number, first: string): Said {
  const { text, to, cut } = many(layer, at, isOctal, first < '4' ? 3 : 2);
  return { text: String.fromCharCode(Number.parseInt(text, 8)), to, cut };
}

/**
 * `\e9 ` of a style: six digits at the most, and a blank that ends them. Up to `\7` it is what octal
 * has it for, a control no value holds, and a value that ends in `\7` does not take the blank behind it.
 */
function inStyle(layer: Layer, at: number): readonly Said[] {
  const digits = many(layer, at, isHex, 6);
  const point = Number.parseInt(digits.text, 16);
  if (!(point > 7 && point <= 0x10_ffff)) {
    return digits.cut === true ? [{ text: '', to: digits.to, cut: true }] : [];
  }
  const end = one(layer, digits.to, isBlank);
  const to = end === undefined || end.text === '' ? digits.to : end.to;
  // The line end of a Windows file is one blank.
  const next = end?.text === '\r' ? layer.at(to) : undefined;
  const past = next?.text === '\n' ? next.to : to;
  return [{ text: String.fromCodePoint(point), to: past, cut: digits.cut }];
}

/** What is behind a `\`, as JSON and JavaScript read it, and then as a style does. */
function inScript(layer: Layer, at: number): readonly Said[] {
  const kind = layer.at(at);
  const code = kind.text.charCodeAt(0);
  if (isLineEnd(code)) {
    const next = layer.at(kind.to);
    return [{ text: '', to: kind.text + next.text === '\r\n' ? next.to : kind.to }];
  }
  if (kind.text === 'x') return inBytes(layer, each(layer, kind.to, TWO_HEX), IN_SCRIPT);
  if (kind.text !== 'u') {
    const control = CONTROLS.get(kind.text);
    const itself = control === undefined ? kind : { text: control, to: kind.to };
    if (!isHex(code)) return [itself];
    return [isOctal(code) ? inOctal(layer, at, kind.text) : itself, ...inStyle(layer, at)];
  }
  const brace = one(layer, kind.to, isOpenBrace);
  if (brace === undefined || brace.text === '') return inUnit(layer, kind.to);
  const digits = many(layer, brace.to, isHex);
  const end = one(layer, digits.to, isCloseBrace);
  if (end === undefined || end.text === '') return end === undefined ? [] : [end];
  const point = Number.parseInt(digits.text, 16);
  return point <= 0x10_ffff ? [{ text: String.fromCodePoint(point), to: end.to }] : [];
}

/** What the escape that `said` may begin stands for, the likeliest first. None: it begins none. */
function meaningsOf(layer: Layer, { text, to }: Said): readonly Said[] {
  const code = text.charCodeAt(0);
  if (code === PLUS) return [{ text: ' ', to }];
  if (code === AMPERSAND) return inHtml(layer, to);
  if (code === BACKSLASH) return inScript(layer, to);
  if (code !== PERCENT) return [];
  const mark = one(layer, to, isU);
  if (mark !== undefined && mark.text !== '') return inUnit(layer, mark.to);
  return inBytes(layer, each(layer, to, TWO_HEX), IN_ADDRESS);
}

const asItIs = (text: string): Layer => ({
  text,
  at: (place) =>
    place < text.length
      ? { text: text.charAt(place), to: place + 1 }
      : { text: '', to: text.length, cut: true },
});

/** What stands there once `meanings` is read. Cut short it may be no escape, and then is `said`. */
const read = (said: Said, [meaning]: readonly Said[]): Said => {
  if (meaning === undefined) return said;
  return meaning.text !== '' || isNothing(meaning) ? meaning : { ...said, cut: true };
};

/** `layer` with each escape read whose sign is one of `signs`. */
const readOver = (layer: Layer, signs: Kind): Layer => {
  // The same place is asked for a `#`, then for a letter, then for a `;`.
  let asked = -1;
  let answer: Said = { text: '', to: 0 };
  return {
    text: layer.text,
    at(place) {
      if (place === asked) return answer;
      const said = layer.at(place);
      answer = signs(said.text.charCodeAt(0)) ? read(said, meaningsOf(layer, said)) : said;
      asked = place;
      return answer;
    },
  };
};

/** What an escape is written with, however often: behind any other character none goes on. */
const isOfEscape: Kind = (code) =>
  isWord(code) ||
  opens(code) ||
  isHash(code) ||
  isSemicolon(code) ||
  isOpenBrace(code) ||
  isCloseBrace(code);

/**
 * Every character that what begins at a place of `text` may stand for, but the one it is as it
 * stands: what each reader makes of it, alone, behind another, and behind two. Each has its turn on
 * its own: HTML takes `&#3` for a whole number where the address around it still wrote `&#3%39;`.
 */
export function spellingsIn(text: string): (at: number) => readonly Said[] {
  const plain = asItIs(text);
  const firsts = READERS.map((signs) => {
    const once = readOver(plain, signs);
    return [once, ...READERS.map((next) => readOver(once, next))];
  });
  // A reader that finds none of its signs around a place changes nothing there, and is left out.
  const around = new Map<string, readonly Layer[]>();
  let from = 0;
  let to = 0;
  let layers: readonly Layer[] = [];
  const lookAround = (at: number): void => {
    from = at;
    to = at;
    const met = READERS.map(() => false);
    for (let code = text.charCodeAt(to); isOfEscape(code); code = text.charCodeAt(to)) {
      const reader = READERS.findIndex((signs) => signs(code));
      if (reader !== -1) met[reader] = true;
      to += 1;
    }
    const key = met.join();
    layers = around.get(key) ?? [plain, ...firsts.flatMap((first, i) => (met[i] ? first : []))];
    around.set(key, layers);
  };
  return (at) => {
    if (at < from || at >= to) lookAround(at);
    const found: Said[] = [];
    for (const layer of layers) {
      for (const said of meaningsOf(layer, layer.at(at))) {
        const isKnown = found.some(
          (each) => each.text === said.text && each.to === said.to && each.cut === said.cut,
        );
        if (!isKnown) found.push(said);
      }
    }
    return found;
  };
}

/** `text` with each of its escapes read once. A `+` stays one: alone it is no sign of an address. */
export function readOnce(text: string): string {
  const layer = readOver(asItIs(text), (code) => opens(code) && code !== PLUS);
  let all = '';
  for (let at = 0; at < text.length; ) {
    const said = layer.at(at);
    all += said.text;
    at = said.to;
  }
  return all;
}
