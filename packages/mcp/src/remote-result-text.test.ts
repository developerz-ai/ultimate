/**
 * What a model reads of a remote tool's answer. The failure first: every block that was not `text`
 * read as `[resource content]`, so a tool answering a FILE — an embedded resource, or a link to one —
 * answered a model nothing it could use, not even where to look.
 */

import { describe, expect, test } from 'bun:test';
import { resultText } from './remote-wire';

const read = (...content: readonly object[]): string => resultText({ content });

describe('resultText', () => {
  test('an embedded text resource is its text, under the URI it came from', () => {
    expect(
      read(
        { type: 'text', text: 'Found it.' },
        { type: 'resource', resource: { uri: 'file:///src/main.rs', text: 'fn main() {}' } },
      ),
    ).toBe('Found it.\n[resource file:///src/main.rs]\nfn main() {}');
  });

  test('a link names what it links to', () => {
    expect(
      read({
        type: 'resource_link',
        uri: 'https://docs.test/a',
        name: 'Guide',
        description: 'How to start',
        mimeType: 'text/markdown',
      }),
    ).toBe('[resource_link https://docs.test/a: Guide — How to start (text/markdown)]');
    expect(read({ type: 'resource_link', uri: 'https://docs.test/a' })).toBe(
      '[resource_link https://docs.test/a]',
    );
  });

  test('bytes are named, never pasted: a blob, an image, audio', () => {
    expect(
      read({
        type: 'resource',
        resource: { uri: 'file:///a.pdf', mimeType: 'application/pdf', blob: 'JVBERi0=' },
      }),
    ).toBe('[resource file:///a.pdf (application/pdf)]');
    expect(read({ type: 'image', data: 'iVBOR', mimeType: 'image/png' })).toBe(
      '[image content (image/png)]',
    );
    expect(read({ type: 'audio', data: 'UklGR' }, { type: 7 })).toBe(
      '[audio content]\n[unknown content]',
    );
  });
});
