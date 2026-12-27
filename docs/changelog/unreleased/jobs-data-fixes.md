### Fixed

- `@ultimat3/jobs`: a csv export writes an exact negative number as a number. `decimal()`, `bigint()` and `toDecimalString()` answer text, so a refund of `-12.50` was exported as `'-12.50`, which the import refuses. Only a cell that is `-`, digits and at most one fraction is let through; `-1+1` and `-1e5` are still neutralised.
