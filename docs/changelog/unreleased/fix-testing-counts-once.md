### Fixed

- `@ultimat3/testing`: `expect(mock).toHaveBeenCalledWith(...)` is one assertion for `expect.assertions` where it holds. On a `mock()` or a `spyOn` it counted as two. One that fails, and that the test catches, still does, since Bun is asked for its words. What it accepts is unchanged.
- `@ultimat3/cli`: each database probe of `x doctor` opens one session. Five of the six opened the whole pool of the role, 20 for `web`, to ask one question after another, beside an app that runs on the same server.
