// A read of the page that threw: said in the page's own words, at the line of the test that asked.

import { describe, expect, test } from 'bun:test';
import type { CdpConnection, CdpResult } from '@ultimat3/scraping/cdp';
import { cdpE2eTab } from './cdp-e2e-page';
import { thrownIn } from './cdp-evaluated';

/** As Chrome 143 answers `document.querySelector('#gone').textContent`. */
const NULL_READ = {
  exceptionDetails: {
    exceptionId: 1,
    text: 'Uncaught',
    lineNumber: 0,
    columnNumber: 31,
    exception: {
      type: 'object',
      subtype: 'error',
      className: 'TypeError',
      description:
        "TypeError: Cannot read properties of null (reading 'textContent')\n    at <anonymous>:1:32",
    },
  },
};

const tabAnswering = (result: CdpResult['result']) => {
  const connection: CdpConnection = {
    // Answered on a later turn, as a socket does: by then the caller's frames are gone.
    send: async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return { ...(result === undefined ? {} : { result }) };
    },
    once: () => Promise.resolve(true),
    on: () => () => undefined,
    close: () => undefined,
  };
  return cdpE2eTab({
    connection,
    targetId: 't',
    sessionId: 's',
    loadTimeoutMs: 1_000,
    offline: () => Promise.resolve(),
  });
};

const caught = async (work: Promise<unknown>): Promise<Error & { readonly cause?: unknown }> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof Error) return error;
  }
  return expect.unreachable('the read must throw');
};

describe('unit · a read of the page that threw', () => {
  test('says the sentence, and not the word Chrome puts in front of every one', async () => {
    const error = await caught(tabAnswering(NULL_READ).evaluate('…'));
    expect(error.cause).toContain("Cannot read properties of null (reading 'textContent')");
    expect(error.cause).not.toContain('Uncaught');
    expect(error.cause).not.toContain('<anonymous>');
  });

  test('a thrown string, a thrown number and a bare text are said as they are', () => {
    const thrown = (exception?: object) =>
      thrownIn({ exceptionDetails: { text: 'Uncaught', ...(exception ? { exception } : {}) } });
    expect(thrown({ type: 'string', value: 'broken' })).toBe('broken');
    expect(thrown({ type: 'number', value: 7 })).toBe('7');
    expect(thrown({ type: 'string', value: '\nbroken\r\n    at noon' })).toBe(
      String.raw`\nbroken\r\n    at noon`,
    );
    expect(thrown({ type: 'string', value: '' })).toBe('Uncaught');
    expect(thrown()).toBe('Uncaught');
    expect(thrownIn({ result: { value: 1 } })).toBeUndefined();
  });

  test('an error is said whole and without its frames, on one line', () => {
    const description =
      'Error: Missing input\n    at checkout\nTry again\n    at <anonymous>:1:7\n    at <anonymous>:1:9';
    const exception = { type: 'object', subtype: 'error', description };
    expect(thrownIn({ exceptionDetails: { text: 'Uncaught', exception } })).toBe(
      String.raw`Error: Missing input\n    at checkout\nTry again`,
    );
    const last = 'Error: Missing input\n    at checkout\n    at pay (https://a.test/x.js:1:7)';
    const ending = { ...exception, description: last };
    expect(thrownIn({ exceptionDetails: { text: 'Uncaught', exception: ending } })).toBe(
      String.raw`Error: Missing input\n    at checkout`,
    );
  });

  test('names the line that asked, above the driver’s own', async () => {
    const tab = tabAnswering(NULL_READ);
    const error = await caught(tab.evaluate('…'));
    const here = /cdp-evaluated\.test\.ts:(\d+)/.exec(new Error('the line below').stack ?? '')?.[1];
    const frames = (error.stack ?? '').split('\n').filter((line) => line.includes(' at '));
    expect(frames[0]).toContain(`cdp-evaluated.test.ts:${String(Number(here) - 1)}:`);
    expect(frames.some((frame) => frame.includes('cdp-evaluated.ts'))).toBe(true);
  });
});
