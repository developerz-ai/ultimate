### Fixed

- `@ultimat3/cli`: `x docs` answers a command typed with a path, `x g route /offline`, with the page that
  says to run `x g route`. The slash hid the command, so any page about a route came as high (#2021).
