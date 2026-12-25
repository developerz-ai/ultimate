// Single responsibility: text cut to a length without splitting a character. A plain `slice` lands
// inside a surrogate pair as easily as beside one, and half a pair is text `jsonb` refuses — so a
// transcript, an audit row or an error clipped through an emoji was lost where it was stored.

/**
 * At most `max` UTF-16 units of `text`, off its start or its end: the plain slice, one unit shorter
 * where that would leave half a surrogate pair. The one cut for text that is stored or sent; the
 * caller adds its own marker, and counts what was dropped off the RESULT's length.
 */
export function cutText(text: string, max: number, from: 'start' | 'end' = 'start'): string {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  if (from === 'start') {
    const last = text.charCodeAt(max - 1);
    return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
  }
  const at = text.length - max;
  const first = text.charCodeAt(at);
  return text.slice(first >= 0xdc00 && first <= 0xdfff ? at + 1 : at);
}
