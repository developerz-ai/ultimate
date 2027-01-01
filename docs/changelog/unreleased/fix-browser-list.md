### Highlights

- **`x dev`, `x build` and `x verify` are quiet again.** Since 1 January 2027 an app whose lockfile holds last summer's browser data was told `Browserslist: browsers data (caniuse-lite) is 6 months old`. There is nothing to change in your app, and no need to run the command that message names.

### Fixed

- `@ultimat3/cli`: `x dev`, `x build`, `x verify` and `x upgrade` no longer print `Browserslist: browsers data (caniuse-lite) is 6 months old`. It comes up as soon as that data in an app's lockfile is half a year old, for many from 2027-01-01 on. The compiler of the islands asked for a browser list that nothing in it reads. What it compiles to is the same, and a `browserslist` of your own is not read by it any more: one it did not understand broke the build.
