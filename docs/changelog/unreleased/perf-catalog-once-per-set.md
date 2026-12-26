### Changed

- `@ultimat3/mcp`: a `catalog:` that answers the same `runtimeTool()` values in the same groups again
  is merged with the static tools once, not on every request. The catalog is still asked every time,
  and visibility, scope and policy are still asked of every caller. With 4,000 tools, processor time
  for one call through a dispatcher: 2.3 ms before, 0.5 ms now.

### Added

- `@ultimat3/action`: `toolGateRevision()` moves whenever `toolGateFor` could answer otherwise.
