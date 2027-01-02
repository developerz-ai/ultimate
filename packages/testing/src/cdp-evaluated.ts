// What a `Runtime.evaluate` came back with: the value, or the page's own throw said in full and at the
// line of the test that asked. Chrome answers a throw with the word "Uncaught" and the sentence beside
// it, and an awaited DevTools call resumes with no frame of its caller.

import { CdpCallFailedError } from '@ultimat3/scraping/cdp';
import { axRecord } from './ax-node';
import { shown } from './cdp-console-capture';

const isFrame = (line: string): boolean =>
  line.startsWith('    at ') && /(?:\d|<anonymous>|native)\)?$/.test(line);

/**
 * What was thrown, on one line. An error's frames are left out: they are positions in the expression
 * the driver sent. Anything else that is thrown has none, so a line of it is a line of what it says.
 */
const sentence = (exception: unknown): string => {
  const lines = (shown(exception) ?? '').split('\n');
  // From the end, and only what ends on a place: a line of the message may read like a frame.
  if (axRecord(exception)?.['subtype'] === 'error') {
    while (lines.length > 1 && isFrame(lines.at(-1) ?? '')) lines.pop();
  }
  return lines.join('\\n').replaceAll('\r', '\\r');
};

/** What the page threw, when `Runtime.evaluate` answered with an exception rather than a value. */
export const thrownIn = (result: Record<string, unknown> | undefined): string | undefined => {
  const thrown = axRecord(result?.['exceptionDetails']);
  if (thrown === undefined) return undefined;
  const said = sentence(thrown['exception']);
  if (said !== '') return said;
  const text = thrown['text'];
  return typeof text === 'string' ? text : 'the expression threw in the page';
};

/** `Runtime.evaluate`'s answer, unwrapped. Every field here is somebody else's JSON. */
export const evaluated = (result: Record<string, unknown> | undefined): unknown => {
  const threw = thrownIn(result);
  if (threw !== undefined) {
    throw new CdpCallFailedError({ method: 'Runtime.evaluate', detail: threw, inPage: true });
  }
  return axRecord(result?.['result'])?.['value'];
};

/**
 * `ask`, whose failure points at the line that called it: the frames are taken before the first
 * await, and go above the driver's own. A test with ten reads of the page says which one threw.
 */
export function atCaller<Args extends unknown[], T>(
  ask: (...args: Args) => Promise<T>,
): (...args: Args) => Promise<T> {
  return function called(...args) {
    const from: { stack?: string } = {};
    Error.captureStackTrace(from, called);
    return ask(...args).catch((error: unknown) => {
      if (error instanceof Error) {
        const own = (error.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line));
        const caller = (from.stack ?? '').split('\n').slice(1);
        error.stack = [`${error.name}: ${error.message}`, ...caller, ...own].join('\n');
      }
      throw error;
    });
  };
}
