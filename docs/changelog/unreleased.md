# Unreleased

### Fixed

- `@ultimat3/cli`: a test helper under `packages/db/src` is no longer part of the schema. The `drift` step asked for `x db gen` when one was added or edited, and the re-recorded hash then collided with every open branch that brought a migration. Left out are `*.fixture.ts`, `*-fixture.ts` and a folder called `testing/`, as `*.test.ts` was before. A seed or SQL kept as text there still counts. Nothing to do on the upgrade: a hash recorded before stays valid. The first edit of such a helper may ask for `x db gen` once more, unless a migration was generated since (#1949).
