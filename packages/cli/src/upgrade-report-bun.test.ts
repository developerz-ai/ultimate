// `x upgrade --json`'s `bun.to`: the range the app holds after the hop. An app already above the
// release's floor keeps its own, so the report never reads as lowering it.

import { describe, expect, test } from 'bun:test';
import { bunAfter } from './upgrade-report';

describe('unit · the hop reports the Bun range the app ends on', () => {
  test('an app above the release floor keeps its own range', () => {
    expect(bunAfter('>=1.5.0', '>=1.4.4')).toBe('>=1.5.0');
  });

  test('an app at the release floor reads the release range', () => {
    expect(bunAfter('>=1.4.4', '>=1.4.4')).toBe('>=1.4.4');
  });

  test('an app below the release floor is raised to it', () => {
    expect(bunAfter('>=1.3.0', '>=1.4.4')).toBe('>=1.4.4');
  });

  test('no pin, or no release range: the release range, as before', () => {
    expect(bunAfter(null, '>=1.4.4')).toBe('>=1.4.4');
    expect(bunAfter('>=1.5.0', null)).toBeNull();
  });
});
