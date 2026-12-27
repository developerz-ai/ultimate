### Fixed

- `@ultimat3/cli`: an island that loads a part of itself with `import()` tells the browser to fetch the files of that part ahead, under the names they are served by. Since Bun 1.5 it named files that do not exist: each was a 404 in the console, and the real ones were fetched one round trip later.
- `@ultimat3/cli`: an island that loads another island with `import()` fails the build with `X_BUILD_FAILED`, which names both. It was a 404 in the browser when the part was asked for. Move what both need to a module that is no island.
