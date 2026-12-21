// The exit marker in the supervisor's output: stripped wherever a chunk boundary cuts it, told
// after the text before it, and never swallowing an app's own text — unterminated input included.

import { describe, expect, test } from 'bun:test';
import { drainMarked, exitMark, splitMarks } from './e2e-app-process-output';

const encoder = new TextEncoder();

/** `text` as a stream cut at `cuts` (byte offsets): the pipe decides where chunks end. */
const chunked = (text: string, cuts: readonly number[]): ReadableStream<Uint8Array> => {
  const bytes = encoder.encode(text);
  const edges = [0, ...cuts, bytes.length];
  return new ReadableStream({
    start(controller) {
      for (let at = 1; at < edges.length; at += 1) {
        controller.enqueue(bytes.slice(edges[at - 1], edges[at]));
      }
      controller.close();
    },
  });
};

const drained = async (stream: ReadableStream<Uint8Array>) => {
  const events: string[] = [];
  let text = '';
  await drainMarked(
    stream,
    (more) => {
      text += more;
      events.push(`text ${more}`);
    },
    (id) => events.push(`mark ${String(id)} after ${text}`),
  );
  return { text, events };
};

describe('the exit marker', () => {
  test('stripped and told, wherever the pipe cut it', async () => {
    const whole = `port in use${exitMark(12)}next app`;
    for (let cut = 0; cut <= encoder.encode(whole).length; cut += 1) {
      const { text, events } = await drained(chunked(whole, [cut]));
      expect(text).toBe('port in usenext app');
      expect(events.filter((event) => event.startsWith('mark'))).toEqual([
        'mark 12 after port in use',
      ]);
    }
  });

  test('two marks in one chunk, one per pipe, are each told', async () => {
    const { text, events } = await drained(chunked(`${exitMark(1)}a${exitMark(2)}`, []));
    expect(text).toBe('a');
    expect(events).toEqual(['mark 1 after ', 'text a', 'mark 2 after a']);
  });

  test('an unterminated start at the end of the stream is the app’s text, not swallowed', async () => {
    const start = exitMark(3).slice(0, -2);
    const { text, events } = await drained(chunked(`tail${start}`, [2]));
    expect(text).toBe(`tail${start}`);
    expect(events.some((event) => event.startsWith('mark'))).toBe(false);
  });

  test('a start followed by no id is text, and the scan moves on to a real mark after it', () => {
    const lookalike = `${exitMark(4).slice(0, -2)}oops`;
    expect(splitMarks(`${lookalike}${exitMark(5)}`, false)).toEqual({
      parts: [lookalike, 5],
      carry: '',
    });
  });

  test('a prefix of the start is held for the next chunk, and released at the end', () => {
    const prefix = exitMark(6).slice(0, 4);
    expect(splitMarks(`out${prefix}`, false)).toEqual({ parts: ['out'], carry: prefix });
    expect(splitMarks(`out${prefix}`, true)).toEqual({ parts: [`out${prefix}`], carry: '' });
  });
});
