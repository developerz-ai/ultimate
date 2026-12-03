### Fixed

- `@ultimat3/core` `reviveWireDates` no longer assigns through a caller-named `__proto__` path segment, so a wire-date header cannot mutate an answer's prototype during revival.
