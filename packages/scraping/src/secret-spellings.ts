// How one character may be WRITTEN, and so how a secret may stand in a text. Every character is asked
// on its own, so which of them a writer escaped is no question. `secret-search.ts` asks.
//
// Itself · `+` for a space · a byte, `%C3` or `\xC3`, of UTF-8 or of the one-byte pages before it ·
// `%u00E9` · `\u00e9`, `\u{e9}`, `\n`, `\"`, `\'` · `&amp;`, `&eacute`, `&#233;`, `&#xe9;`, and each of
// these written so again, whole or in part: what three readers one behind the other make of it.

import { namedReference } from './html-references';

/** What stands at a place of a text, and where the text goes on behind it. */
export interface Said {
  /** Empty only when `cut`. */
  readonly text: string;
  readonly to: number;
  /** The text ends inside what begins here, or may: it may have been another character. */
  readonly cut?: boolean | undefined;
}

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
/** Who reads escapes, each by its own signs and blind to the others': an address, HTML, a script. */
const READERS: readonly Kind[] = [
  (code) => code === PERCENT || code === PLUS,
  (code) => code === AMPERSAND,
  (code) => code === BACKSLASH,
];
/** Whether an escape may begin with it. */
export const opens: Kind = (code) =>
  code === PERCENT || code === AMPERSAND || code === BACKSLASH || code === PLUS;
const isDigit: Kind = (code) => code >= 48 && code <= 57;
const isHex: Kind = (code) => isDigit(code) || ((code | 32) >= 97 && (code | 32) <= 102);
const isWord: Kind = (code) => isDigit(code) || ((code | 32) >= 97 && (code | 32) <= 122);
const isX: Kind = (code) => (code | 32) === 120;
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
const CONTROLS: ReadonlyMap<string, string> = new Map([
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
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

/** What is behind a `\`, as JSON and JavaScript read it. */
function inScript(layer: Layer, at: number): readonly Said[] {
  const kind = layer.at(at);
  const control = CONTROLS.get(kind.text);
  if (control !== undefined) return [{ text: control, to: kind.to }];
  if (kind.text === 'x') return inBytes(layer, each(layer, kind.to, TWO_HEX), IN_SCRIPT);
  // A letter or a digit there makes it one of these or none. Anything else is itself.
  if (kind.text !== 'u') return isWord(kind.text.charCodeAt(0)) ? [] : [kind];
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
const read = (said: Said, [meaning]: readonly Said[]): Said =>
  meaning === undefined ? said : meaning.text === '' ? { ...said, cut: true } : meaning;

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
      if (opens(code)) met[READERS.findIndex((signs) => signs(code))] = true;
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
  const layer = readOver(asItIs(text), opens);
  let all = '';
  for (let at = 0; at < text.length; ) {
    const said = text.charCodeAt(at) === PLUS ? { text: '+', to: at + 1 } : layer.at(at);
    all += said.text;
    at = said.to;
  }
  return all;
}
