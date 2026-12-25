### Added

- `@ultimat3/realtime`: the error of `deviceSocket().request()` for a device that is offline, `X_DEVICE_OFFLINE`, carries `delivered`. `false`: nothing was handed over, so a retry or another route is safe. `true`: the socket closed, or this process stopped, after the request was sent, so the device may have run it, and repeating a write may do it twice. An answer from a node of an older version reads as `true`. Its `cause:` and `fix:` say the same (#1897).
