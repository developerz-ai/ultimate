### Fixed

- The framework repository's test rules report frozen `Date.now()` duration upper bounds and misleading error durations. Use `performance.now()` for real elapsed time, or `advanceClock` with an exact-value assertion for test-controlled time. Files calling `realClock()` remain exempt.
