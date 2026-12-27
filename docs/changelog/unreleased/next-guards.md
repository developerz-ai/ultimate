### Fixed

- `@ultimat3/cli`: the shipped guard `frozen-clock-limit` reads a function's own parameter as what its
  caller hands over, where it took `started` in `isRecent(started: number)` for a `Date.now()` of the
  same name above it. A limit handed to `page.evaluate(fn, …)` behind the function is found (#2021).
- `@ultimat3/cli`: the `fix:` of the shipped guard `unzoned-date` names the zoned call for a
  `toDateString()` or `toTimeString()` that is handed an argument, for neither takes options to add a
  zone to, and its line for a number holds no `…` (#2021).
