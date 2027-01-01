### Fixed

- `@ultimat3/cli`: `x dev`, `x build`, `x verify` and `x upgrade` no longer print `Browserslist: browsers data (caniuse-lite) is 6 months old`, which every app saw from 2027-01-01 on. The compiler of the islands asked for a browser list that nothing in it reads. What it compiles to is the same, and a `browserslist` of your own is not read by it any more: one it did not understand broke the build.
