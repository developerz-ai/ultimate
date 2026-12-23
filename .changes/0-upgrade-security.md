### Security

- `@ultimat3/cli`: `x new` writes the `overrides` entry that keeps `bun audit` clean (GHSA-wp8c-jm64-5g84, `parse5` under the Solid compiler; not reachable), and `x doctor` names `parse5` and `semver` 6.x below their advisory floors, each with a command that clears it.
