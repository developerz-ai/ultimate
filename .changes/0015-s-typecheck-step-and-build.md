### Fixed

- `x verify`'s typecheck step and `bun run typecheck` build two projects at once by default (`tsc -b --builders 2`; a `--builders N` passed to `bun run typecheck` wins, and an app's own `typecheckBin` runs unchanged): at the default width a cold `tsc -b` of this repository peaked at 5.3-8.2 GB, at two 3.4-4.1 GB in no more time.
