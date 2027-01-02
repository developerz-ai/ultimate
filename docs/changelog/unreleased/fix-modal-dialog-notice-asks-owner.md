### Fixed

- `@ultimat3/ui`: a `Dialog` or `Drawer` closed by the first Escape after a load tells its owner during the `cancel` event, so the focus handoff is not a task late and keystrokes typed in between are not lost; the native `close` that follows does not ask again (issue #2290).