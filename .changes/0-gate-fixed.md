### Fixed

- `@ultimat3/cli`: `x verify` under a memory cap overlaps only the steps whose measured peaks fit it, runs one typecheck builder where two do not fit, reads the lower of `memory.high` and `memory.max`, and prints the compiler line it chose (#1798).
- `@ultimat3/cli`: a red suite names the failing files and its fix reruns the first alone, `live` and `e2e` included. Overlong output lines are cut in `x verify` and `x test`.
- `@ultimat3/testing`: `mountIsland`'s `style.cssText` keeps a `;` inside a string or `url(…)`.
- `@ultimat3/cli`: the `budgets` step builds again when any file under the app's source directories changed, not only TypeScript.
- `@ultimat3/testing`: the e2e browser draws WebGL in software again on a machine with no GPU; Chrome 159 stopped falling back to it unasked. A scrape's browser is unchanged.
- `@ultimat3/cli`: `x verify` and `x test` name the failing files on GitHub Actions, and a green run under `FORCE_COLOR` is no longer reported as cut short.
- `@ultimat3/cli`: a red run of more than 20 tests names the file that failed. Bun lists its failures again at the end, and `x test`, `x verify` and the MCP server's `tests.run` read that list as more of the last file: each failure was counted twice, and a file that had passed was named beside the red one.
