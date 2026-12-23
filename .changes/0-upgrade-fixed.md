### Fixed

- `@ultimat3/cli`: codemod `solid-2-effect-split` no longer writes an apply whose value Solid 2 throws on, no longer moves reads of refs, browser globals and later names, and repairs an apply that answers a signal's setter.
- `@ultimat3/cli`: every codemod keeps CRLF and the BOM, `on-mount` keeps the formatter's width, and `testing-kits-out-of-app` leaves a kit that reads its own directory or that `bunfig.toml` names.
- `@ultimat3/cli`: an empty `match` in `guards/shipped.json` no longer hangs the guard scan, and `x upgrade --plan` skips binary files.
- `@ultimat3/render`, `@ultimat3/cli`: after an upgrade, stylesheets and cached islands are built against the installed packages. The old version's were served until `.x/cache` was deleted.
- `@ultimat3/cli`: `x doctor`'s `oidc-by-hand` no longer flags a message or a `fix:` naming the discovery path, and finds a helper that reads `jwks_uri` itself.
- `@ultimat3/cli`: codemod `island-budgets` raises the dashboard, resource and offline page budgets `x new` wrote to what 33.2.0 measures, so an app nobody edited stays green; a budget you wrote or raised is left alone.
- `@ultimat3/cli`: `x g` reads an app's source in any formatter style: columns, imports and registrations no longer assume two spaces, single quotes and semicolons, and columns it cannot read are said, not guessed.
- `@ultimat3/cli`: `x doctor` warns when an app pins `@ultimat3/*` at two exact versions (`X_PACKAGE_DUPLICATED`), naming the manifest left behind and the version to write.
- `@ultimat3/cli`: `x upgrade`'s `agents-md-budget-promoted` raises `agentsMdMaxBytes` only where the new guard rows do not fit; it was offered on every hop to an app whose brief had room.
