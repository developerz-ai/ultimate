### Fixed

- The framework's own test fixtures link a dependency into their sandbox once (#1417): a link a repeated or a concurrent setup already made, to the same target, is the setup done instead of `EEXIST`, and any other entry at that path is refused as `X_INVARIANT`, naming what is there.
