// The commit verdict `goto` reaches after a budget with no load: only two real loader ids prove a
// navigation committed, so a frame read that failed can never pass a goto on the page being left.

import { describe, expect, test } from 'bun:test';
import { committedSince, droppedReply, navigateReply } from './cdp-e2e-navigate';

const named = navigateReply({ result: { loaderId: 'loader-2' } });
const dropped = droppedReply(undefined);

describe('committedSince', () => {
  test('a reply that named a loader: committed exactly when the frame holds it', () => {
    expect(committedSince(named, 'loader-1', 'loader-2')).toBe(true);
    expect(committedSince(named, 'loader-1', 'loader-1')).toBe(false);
    expect(committedSince(named, undefined, 'loader-2')).toBe(true);
  });

  test('a dropped reply: committed only when two real loaders differ', () => {
    expect(committedSince(dropped, 'loader-1', 'loader-2')).toBe(true);
    expect(committedSince(dropped, 'loader-1', 'loader-1')).toBe(false);
  });

  test('a failed frame read on either side is no proof of a commit', () => {
    // `undefined !== 'loader-1'` read as "moved on" settled a dead navigation on the old page.
    expect(committedSince(dropped, 'loader-1', undefined)).toBe(false);
    expect(committedSince(dropped, undefined, 'loader-1')).toBe(false);
    expect(committedSince(dropped, '', 'loader-1')).toBe(false);
    expect(committedSince(named, 'loader-1', undefined)).toBe(false);
  });
});
