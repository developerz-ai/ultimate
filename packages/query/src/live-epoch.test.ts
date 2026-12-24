// The epoch `LiveQuery.resume()` compares: core's `APP_VERSION`, once `X_BUILD_ID`, which nothing sets.
// It is no name for a deploy: an image names its `BUILD_ID` only, and every one of them is `dev`.

import { afterEach, expect, test } from 'bun:test';
import { installBuildId } from '@ultimat3/core/adapter';
import { liveEpoch } from './live';

const before = Bun.env['APP_VERSION'];
afterEach(() => {
  if (before === undefined) delete Bun.env['APP_VERSION'];
  else Bun.env['APP_VERSION'] = before;
});

test('the epoch is APP_VERSION, and dev when no build is named', () => {
  Bun.env['APP_VERSION'] = 'build-42';
  expect(liveEpoch()).toBe('build-42');
  delete Bun.env['APP_VERSION'];
  expect(liveEpoch()).toBe('dev');
});

test('a deploy that changes BUILD_ID alone leaves the epoch as it was, and APP_VERSION moves it', () => {
  delete Bun.env['APP_VERSION'];
  const undo = installBuildId('build-1');
  const first = liveEpoch();
  undo();
  const undoNext = installBuildId('build-2');
  try {
    expect(liveEpoch()).toBe(first);
    Bun.env['APP_VERSION'] = 'release-2';
    expect(liveEpoch()).not.toBe(first);
  } finally {
    undoNext();
  }
});
