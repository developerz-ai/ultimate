### Fixed

- The framework repository's test rules report frozen `Date.now()` duration upper bounds and misleading error durations. Use `performance.now()` for real elapsed time, or `advanceClock` with an exact-value assertion for test-controlled time. Files calling `realClock()` remain exempt.
- The guard recognizes aliased `realClock` imports, assertion labels, reversed upper bounds and `expect.unreachable` messages, preserves captures in control-flow blocks and across property assignments, and indexes expression ranges, message sites and source lines to keep scans bounded. Diagnostics distinguish controlled clock advances from wall-clock duration.
