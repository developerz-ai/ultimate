### Fixed

- `@ultimat3/ui`: `Toaster` no longer ships `Button` and `Spinner` for an action a toast may never have. The action is a native `<button type="button">` in a small ghost button's look. An island with a `Toaster` and its store is 52,459 B, 1,517 B less (21,099 B gzipped, 520 less). One that draws a `Button` of its own as well grows by 159 B (#1972).
