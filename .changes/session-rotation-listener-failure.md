### Fixed

- `@ultimat3/auth`: session rotation now returns the replacement session and invalidates the old id even when a `rotated` cleanup listener throws. The core log sink reports each failed listener without logging its error text or session credentials.
- `@ultimat3/pwa`: sign-out removes push subscriptions still bound to deleted sessions after a failed move, without taking another active sign-in's devices.
