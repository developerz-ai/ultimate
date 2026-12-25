### Fixed

- `@ultimat3/realtime`: an island that names its own channel no longer carries the sync node's error classes and server titles. `channelRef()` took its refusal from `errors.ts`, which brings both titles tables. An island of `useChannel` and one `channelRef()` is 10,173 B, 2,184 B less (4,552 B gzipped, 557 less). `TopicForbiddenError` is the same class with the same code, cause and fix, from the same import (#1966).
- `@ultimat3/ui`: `Toaster` no longer ships `Button` and `Spinner` for an action a toast may never have. The action is a native `<button type="button">` in a small ghost button's look. An island with a `Toaster` and its store is 52,459 B, 1,517 B less (21,099 B gzipped, 520 less). One that draws a `Button` of its own as well grows by 159 B (#1972).
