### Added

- `hardcoded-secret` reads the JSON under `apps/` and `packages/`: a settings file, and the key file a cloud
  provider hands out. A path with `fixture` or `fixtures` in it is left alone, unless that is only the name of the
  app or the package. What it finds there is a warning in every app, also in one whose `guards/shipped.json` gates the rule.

### Changed

- `x verify`, step `typecheck`: the first run after an install starts from nothing, and takes as long as a
  cold one. So does the first run after this upgrade. `.x/typecheck-install` holds what the stored result was
  made against; a CI job that caches `*.tsbuildinfo` has to cache that file with it, or every run is cold.
  A `tsc` started by hand reads its `.tsbuildinfo` as before.

### Fixed

- `x verify`, step `typecheck`: an error that `bun add` had ended was reported again, until somebody deleted
  the `.tsbuildinfo`; after `bun remove` the step stayed green where a cold run was red. TypeScript 7.1 does
  this for TS2883 (a workspace exports a type of a package it does not list). An app with project `references`
  could also be green after an upgrade to a version the install already had in its cache, and after a dependency
  that is a folder (`file:`) was changed and installed again. A package edited by hand in `node_modules` and then put
  back by a fresh install is still not noticed there: delete `.x/typecheck-install`.
- `X_TYPECHECK_FAILED` for TS2883 prints the command that ends it, where the compiler's message shows which
  installed package the type is from: `bun add <package>@<version> --cwd <workspace>`, or `bun install` for
  one that workspace already lists. It said to edit the line, and still does where no package is shown.
- `x shot`: a page that hangs while it loads is refused when its time is over, and the error names the
  navigation. It took five more seconds and named `Runtime.evaluate`.
- `x dev`: started in the moment another `x dev` gave the folder back, it takes it. It waited a second and
  refused with `X_DEV_ALREADY_RUNNING`, in a folder nobody had.
- `x deploy`: a step that misses another tag of the app's own repository no longer says to build the app's
  image. Nor does one that misses another registry's or owner's image whose path ends in the app's. Docker's words
  are matched by the whole reference, with tag and digest where they name one.
- `X_APP_IMPORT_UNRESOLVED`: the file it suggests is at most one directory from the one that was written. It
  could be three away, or the one next to the importer though another was closer. A folder whose name starts
  with a dot is suggested as `./.name/…`.
- `hardcoded-secret`: a file in `docker/` that two of its patterns name, such as `Dockerfile.config.json`, is
  one finding, not two.
- `x heavy run --short`, on Linux: a process that is being killed counts until it is gone. Its place could be
  given back a moment sooner, because the kernel hides its environment first.
