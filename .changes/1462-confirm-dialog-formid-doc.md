### Fixed

- `@ultimat3/ui`: `ConfirmDialog`'s `formId` documents which variant posts natively: with `action`, controls outside the dialog posted through `form="<formId>"` go with the confirm; with `onConfirm` the submit handler cancels the native POST and the island receives their values in `FormData` (#1462).
