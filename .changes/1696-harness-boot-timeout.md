### Fixed

- `describeApp` and `testApp` give a boot its own 120 s budget and await a boot whose hook was cut off before tearing down, so a slow database clone no longer leaves its frozen clock and network seal to the rest of the file.
- The sealed network seals `node:dns`'s module functions in their own right, named imports included, so it keeps refusing unmocked names on Bun 1.4.6, whose `node:dns` no longer resolves through `Bun.dns`.
