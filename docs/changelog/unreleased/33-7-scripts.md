### Fixed

- The [upgrade page](https://github.com/developerz-ai/ultimate/wiki/Upgrading) names two things of 33.6.0 it
  left out. A call with an `idempotencyKey` to an action declared `idempotent: true` goes on to its end when its
  page is left, and is answered under that key afterwards. And the in-memory driver hands `lock()` and
  `lockKey()` on a little later than 33.5 did, so a test that races two calls may see another order; the row
  says what to change in the test. Seven rows that stood under 33.5.0 are now under the release they are about.
  No code changed for this.
