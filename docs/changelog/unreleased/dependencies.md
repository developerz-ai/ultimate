### Changed

- A new app pins Solid 2.0.6 and Biome 2.6.12. An existing app keeps the versions it pins: the peer range is
  still `^2.0.5`.
- `@ultimat3/cli` compiles islands with `@solidjs/babel-plugin` 2.0.5.
- The framework is built and tested with TypeScript 7.1.2, which `^7.0.2` already installs in a new app. 7.1
  refuses an export whose type comes from a package its workspace does not list (TS2883), where 7.0 let it
  pass: add that package to the workspace.
