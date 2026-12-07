### Added

- `deviceSocket(...).request(ctx, deviceId, frame, { socketId })` delivers only while that socket still holds the device; a reconnect in between answers `X_DEVICE_OFFLINE` and sends nothing, so a multi-frame transfer never continues on a socket that missed its start (#1642).
