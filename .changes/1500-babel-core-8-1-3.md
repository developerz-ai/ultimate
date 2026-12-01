### Changed

- `@ultimat3/cli` requires `@babel/core` `^8.1.3`. From 8.1.3 Babel swaps `Error.prepareStackTrace` only around formatting one error's stack and restores it in a `finally`, so the island loader no longer saves and restores the hook around a transform: that guard, which held it against the install-once behaviour of 8.1.0 and 8.1.2, is gone.
