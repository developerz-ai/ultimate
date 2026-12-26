### Fixed

- `@ultimat3/cli`: an embedded database holder detects control-file changes even when an in-place rewrite keeps the same file size and filesystem timestamp, so it gives up a directory another opener or backup has changed.
