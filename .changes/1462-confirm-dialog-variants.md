### Fixed

- `@ultimat3/ui`: `ConfirmDialog`'s `formId` is declared on `ConfirmDialogPostProps` and `ConfirmDialogIslandProps` themselves, not on the shared base both extend, so the addition is optional-member-only and `ConfirmDialogIslandProps` / `ConfirmDialogPostProps` are no longer reported as changed (#1462). `scripts/lib/public-api.lock.json` records the additive changes merged since the last release.
