### Fixed

- `deviceSocket`: a socket's frames reach `onFrame` only after its own `onOpen` has settled, so a device's first frame, sent as soon as it reads `hello`, can no longer overtake the `onOpen` that records its socket (#1633).
