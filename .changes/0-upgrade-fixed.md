### Fixed

- `@ultimat3/cli`: codemod `solid-2-effect-split` no longer writes an apply whose value Solid 2 throws on, no longer moves reads of refs, browser globals and later names, and repairs an apply that answers a signal's setter.
- `@ultimat3/cli`: every codemod keeps CRLF and the BOM, `on-mount` keeps the formatter's width, and `testing-kits-out-of-app` leaves a kit that reads its own directory or that `bunfig.toml` names.
- `@ultimat3/cli`: an empty `match` in `guards/shipped.json` no longer hangs the guard scan, and `x upgrade --plan` skips binary files.
- `@ultimat3/render`, `@ultimat3/cli`: after an upgrade, stylesheets and cached islands are built against the installed packages. The old version's were served until `.x/cache` was deleted.
- `@ultimat3/cli`: `x doctor`'s `oidc-by-hand` no longer flags a message or a `fix:` naming the discovery path, and finds a helper that reads `jwks_uri` itself.
- `@ultimat3/cli`: `x g` reads an app's source in any formatter style: columns, imports and registrations no longer assume two spaces, single quotes and semicolons, and columns it cannot read are said, not guessed.
