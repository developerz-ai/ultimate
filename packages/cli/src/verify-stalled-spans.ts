// Single responsibility: the parts of a text that are hidden. Where a known value stands in it, and the
// text without them, line for line. What is a credential is `verify-stalled-redact.ts`'s to say.

import { REDACTED } from '@ultimat3/core';

/** From one character of a text to before another: what a rule hides of it. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

/**
 * Puts one that begins no earlier than the last of `spans` behind them, or makes that one longer: many
 * hits side by side are one span, those on lines of their own too, for no line end is ever hidden.
 */
function put(spans: { from: number; to: number }[], text: string, { from, to }: Span): void {
  const last = spans.at(-1);
  if (last !== undefined && (from <= last.to || (from === last.to + 1 && text[last.to] === '\n')))
    last.to = Math.max(last.to, to);
  else spans.push({ from, to });
}

/**
 * `text` without its `spans`, however they lie over each other. Line for line, so that line 40 of the
 * raw text is still line 40 of what is shown.
 */
export function without(text: string, spans: readonly Span[]): string {
  const apart: { from: number; to: number }[] = [];
  for (const span of spans.filter(({ from, to }) => to > from).sort((a, b) => a.from - b.from))
    put(apart, text, span);
  let out = '';
  let at = 0;
  for (const { from, to } of apart) {
    out += text.slice(at, from) + text.slice(from, to).replace(/[^\n]+/g, REDACTED);
    at = to;
  }
  return out + text.slice(at);
}

/** For each character of `value`, how many up to it are the beginning of `value` once more. */
function repeatsOf(value: string): readonly number[] {
  const repeats = [0];
  for (let at = 1, same = 0; at < value.length; at += 1) {
    while (same > 0 && value[at] !== value[same]) same = repeats[same - 1] ?? 0;
    if (value[at] === value[same]) same += 1;
    repeats.push(same);
  }
  return repeats;
}

/**
 * Where `value` stands in `text`, inside of itself as well. One pass from a hit on (Knuth, Morris and
 * Pratt): a value and a text that are one character over and over would be compared at each of them.
 */
function hitsOf(text: string, value: string): readonly Span[] {
  const spans: { from: number; to: number }[] = [];
  let from = text.indexOf(value);
  if (from < 0) return spans;
  const repeats = repeatsOf(value);
  const again = repeats.at(-1) ?? 0;
  while (from >= 0) {
    let to = from + value.length;
    put(spans, text, { from, to });
    for (let same = again; same > 0 && to < text.length; ) {
      while (same > 0 && text[to] !== value[same]) same = repeats[same - 1] ?? 0;
      if (text[to] === value[same]) same += 1;
      to += 1;
      if (same < value.length) continue;
      put(spans, text, { from: to - value.length, to });
      same = again;
    }
    from = text.indexOf(value, to);
  }
  return spans;
}

/** Each of the values in `known`, none of them empty, wherever it stands: inside of itself as well. */
export const knownIn = (text: string, known: readonly string[]): readonly Span[] =>
  known.flatMap((value) => hitsOf(text, value));

/** `text`, as long as it is, with blanks for `spans`: apart from each other, and in their order. */
export function blanked(text: string, spans: readonly Span[]): string {
  let out = '';
  for (const { from, to } of spans)
    out += text.slice(out.length, from) + text.slice(from, to).replace(/[^\n]/g, ' ');
  return out + text.slice(out.length);
}

export const lineEnd = (text: string, from: number): number => {
  const end = text.indexOf('\n', from);
  return end < 0 ? text.length : end;
};

/** Where `end`, a pattern that is global, is next found. */
export const firstOf = (end: RegExp, text: string, from: number): number => {
  end.lastIndex = from;
  return end.exec(text)?.index ?? text.length;
};
