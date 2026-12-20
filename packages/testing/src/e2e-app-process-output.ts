// Single responsibility: the end-of-app marker in the supervisor's output. An app's exit is told
// over IPC and its output arrives on a pipe, so the report could land first and a port clash's
// last line was not yet in the tail `isPortClash` reads. The supervisor writes this marker into
// BOTH pipes after the app has exited — behind every byte the app wrote — and the reader strips it.

/** Opens a marker; the app's id and `MARK_END` follow. NUL-led: no app prints it as text. */
const MARK_START = '\u0000x-e2e-app-exited ';
const MARK_END = '\u0000';
/** An id is a few digits: a start followed by more than this, unterminated, is the app's text. */
const ID_CHARS_MAX = 16;

/** The marker the supervisor writes for app `id`. */
export const exitMark = (id: number): string => `${MARK_START}${String(id)}${MARK_END}`;

/** The longest tail of `text` that is a proper prefix of `MARK_START`: held for the next chunk. */
const heldTail = (text: string): number => {
  for (let keep = Math.min(MARK_START.length - 1, text.length); keep > 0; keep -= 1) {
    if (text.endsWith(MARK_START.slice(0, keep))) return keep;
  }
  return 0;
};

/** The app's text (a string) and the marks (an app id), in the order the pipe carried them. */
export type MarkedPart = string | number;

/**
 * Split `text` into the app's output and the marks it carries, in order. `carry` is what must wait
 * for the next chunk: a marker cut in two. Every iteration consumes text or ends the loop.
 */
export const splitMarks = (
  text: string,
  final: boolean,
): { readonly parts: readonly MarkedPart[]; readonly carry: string } => {
  let rest = text;
  let out = '';
  const parts: MarkedPart[] = [];
  const flushed = (): void => {
    if (out !== '') parts.push(out);
    out = '';
  };
  for (;;) {
    const at = rest.indexOf(MARK_START);
    if (at === -1) {
      const keep = final ? 0 : heldTail(rest);
      out += rest.slice(0, rest.length - keep);
      flushed();
      return { parts, carry: rest.slice(rest.length - keep) };
    }
    out += rest.slice(0, at);
    const from = at + MARK_START.length;
    const end = rest.indexOf(MARK_END, from);
    const body = end === -1 ? rest.slice(from) : rest.slice(from, end);
    if (end === -1 && !final && body.length <= ID_CHARS_MAX && /^\d*$/.test(body)) {
      flushed();
      return { parts, carry: rest.slice(at) };
    }
    if (end !== -1 && /^\d{1,16}$/.test(body)) {
      flushed();
      parts.push(Number(body));
      rest = rest.slice(end + MARK_END.length);
      continue;
    }
    // Not a marker after all: its first character is the app's, and the scan moves past it.
    out += rest.slice(at, at + 1);
    rest = rest.slice(at + 1);
  }
};

/**
 * Read `stream` to its end: the app's text to `heard` and each marker's id to `marked`, in the
 * pipe's order, so whoever a mark tells has already been handed every byte before it.
 */
export async function drainMarked(
  stream: ReadableStream<Uint8Array>,
  heard: (text: string) => void,
  marked: (id: number) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let carry = '';
  const pass = (text: string, final: boolean): void => {
    const split = splitMarks(carry + text, final);
    carry = split.carry;
    for (const part of split.parts) {
      if (typeof part === 'string') heard(part);
      else marked(part);
    }
  };
  for await (const chunk of stream) pass(decoder.decode(chunk, { stream: true }), false);
  pass(decoder.decode(), true);
}
