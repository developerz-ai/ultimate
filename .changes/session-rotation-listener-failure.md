### Fixed

- `@ultimat3/auth`: session rotation now returns the replacement session and invalidates the old id even when a `rotated` cleanup listener throws, reporting the failure through the core log sink.
