### Added

- `@ultimat3/cli`: `x g resource` and `x g entity` take columns, `<name>:<type>[:nullable]`, and write the entity, form, table and tests from them.
- `@ultimat3/cli`: new apps lint un-awaited promises, and the new shipped guard `unawaited-enqueue` reports a dropped `job.enqueue()`.
- `@ultimat3/cli`: a new app's CI does not gate a tree twice once it passed, runs a Markdown-only push through the steps that read it, and publishes its image to another registry when `IMAGE_REGISTRY` is set.
