### Fixed

- `@ultimat3/core` `reviveWireDates` adds a terminal `__proto__` assignment check as defense in depth; the existing traversal guard already rejects that segment, including at the end of a path.
