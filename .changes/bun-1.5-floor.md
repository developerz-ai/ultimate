### Changed

- **BREAKING — (#1) Bun 1.5.0 is the floor.** `engines.bun` is `>=1.5.0` in every `@ultimat3/*`
  manifest and in `create-ultimate`, and `x` / `x doctor` (`REQUIRED_BUN`) refuse Bun 1.4.x with
  `X_BUN_VERSION`. CI, `release.yml`, the framework image (`oven/bun:1.5.0-slim`, Debian 13) and
  the image `x new` scaffolds (`oven/bun:1.5.0-alpine`, by digest) all run 1.5.0, so the floor
  names the one patch this release was tested on (`scripts/bun-pin.test.ts` holds every site to
  CI's patch). `@types/bun` is `1.5.0`. Three workarounds for 1.4.x defects are gone: (a) the
  server `.tsx` prelude imports the bare `@ultimat3/render` again, answered by the render loader's
  runtime `onResolve` (oven-sh/bun#40579, fixed in 1.5.0), so a compiled module no longer carries
  the machine's resolved `file:` URL; (b) an island plugin hands `Bun.build` a path holding `..`
  (a `file:` install's `+..+` store directory) as it is, with no re-export module in between; (c)
  an isolated `bun test` run no longer clears the plugins after each file — 1.5.0 frees each
  finished file's global at the isolation swap itself. `releasePluginsAfterIsolatedFile` stays
  exported from `@ultimat3/testing`, `@deprecated` and a no-op. What 1.5.0 moved: the bundler
  shakes more (a chunk that hydrates nothing loses Solid's `NoHydrateContext`), so island bytes
  were re-measured; `bun.lock` nests `@babel/helper-module-transforms` under
  `@babel/plugin-syntax-jsx` again.
