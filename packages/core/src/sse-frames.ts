// `@ultimat3/core/internal/sse-frames` — the ONE reader of a `text/event-stream` body's frames: the
// browser's `clientStream` and `@ultimat3/mcp`'s remote client both split SSE here. INTERNAL and a
// leaf: a package's wire reader, never an app's, and it imports nothing.

/** One complete frame: its `event` (`message` when unnamed) and its `data:` lines joined. */
export interface SseFrame {
  readonly event: string;
  readonly data: string;
  /** The `x-ultimate-dates` value for this frame's data, when the server named any. */
  readonly dates?: string;
}

const BOUNDARY = /\r?\n\r?\n/;

/** What one event says, or nothing: a keep-alive comment or a bare `event:` has no `data:` line. */
function frameOf(block: string): SseFrame | undefined {
  let event = 'message';
  let dates: string | undefined;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    // A `:` line is a comment — the server's keep-alive.
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('dates:')) dates = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (data.length === 0) return undefined;
  const text = data.join('\n');
  return dates === undefined ? { event, data: text } : { event, data: text, dates };
}

const framesOf = (blocks: readonly string[]): SseFrame[] =>
  blocks.map(frameOf).filter((frame): frame is SseFrame => frame !== undefined);

/**
 * Splits a growing buffer into complete frames; the incomplete tail is handed back. A frame with
 * no `data:` line (a keep-alive comment, a bare `event:`) is no frame. A whole body read at once
 * is `takeFrames(`${text}\n\n`)`: its last frame needs no blank line after it.
 */
export function takeFrames(buffer: string): {
  readonly frames: SseFrame[];
  readonly rest: string;
} {
  const blocks = buffer.split(BOUNDARY);
  const rest = blocks.pop() ?? '';
  return { frames: framesOf(blocks), rest };
}

/** The longest boundary, less one: what of a piece may be the start of a boundary the next one ends. */
const STRADDLE = 3;
/** The start of a boundary at the end of what is held: no part of the event, if the rest follows. */
const BEGUN = /(?:\r?\n)?\r?$/;

export interface SseFrameReader {
  /** The frames `text` completes, up to an event past the cap. Nothing once `over`. */
  push(text: string): readonly SseFrame[];
  /** An event passed the cap: whoever reads stops here, and says so in its own error. */
  readonly over: boolean;
}

/**
 * `takeFrames` for a stream: each piece is looked at once, and the open event is joined when it
 * ends. Calling `takeFrames` on the growing buffer splits an event that never ends again for every
 * piece of it. `maxChars` is the longest event, its blank line not counted: whether one passes it is
 * the same however the stream is cut into pieces.
 */
export function sseFrameReader(maxChars: number): SseFrameReader {
  let open: string[] = [];
  let length = 0;
  let edge = '';
  let over = false;
  const stop = (): void => {
    over = true;
    open = [];
  };
  const hold = (text: string): void => {
    open.push(text);
    length += text.length;
    edge = `${edge}${text}`.slice(-STRADDLE);
    if (length - (BEGUN.exec(edge)?.[0].length ?? 0) > maxChars) stop();
  };
  return {
    get over() {
      return over;
    },
    push(text) {
      if (over) return [];
      if (!BOUNDARY.test(`${edge}${text}`)) {
        hold(text);
        return [];
      }
      const blocks = `${open.join('')}${text}`.split(BOUNDARY);
      const rest = blocks.pop() ?? '';
      const tooLong = blocks.findIndex((block) => block.length > maxChars);
      if (tooLong !== -1) {
        stop();
        return framesOf(blocks.slice(0, tooLong));
      }
      open = [];
      length = 0;
      edge = '';
      hold(rest);
      return framesOf(blocks);
    },
  };
}
