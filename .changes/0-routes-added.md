### Added

- `@ultimat3/cli`: `x routes` prints the permission each page asks for. `--json` adds its cache, navigation and prerender settings, and the file and line each value came from.
- `@ultimat3/manifest`, `@ultimat3/cli`: every route in `x.manifest.json` states its `permissions` and who may cache it, `defineAdmin()` pages included. When a page loses its gate or a permission of it, or a shared cache may newly keep a page rendered per visitor, `contract-diff` stays green and prints `X_ROUTE_EXPOSED` with the pages, both rules and the files. Run `x manifest` after upgrading.
- `@ultimat3/cli`: `x verify` warns on a page that reads a path parameter its route does not have (`X_ROUTE_PARAM_UNKNOWN`).
