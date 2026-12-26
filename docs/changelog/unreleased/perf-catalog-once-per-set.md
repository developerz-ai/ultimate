### Changed

- `@ultimat3/mcp`: a `catalog:` that answers the same `runtimeTool()` values in the same groups again
  is not merged with the static tools again while the server keeps that set. It keeps the most recently
  used ones, 7 to 13 MB together, and always the latest. The catalog is still asked every time, and
  visibility, scope and policy are still asked of every caller. With 4,000 tools, processor time for
  one call through a dispatcher: 2.3 ms before, 0.5 ms now.
- `@ultimat3/mcp`: merging a set costs what the set adds, however many static tools there are. With
  4,000 static tools and a set of one: 3.5 ms before, 0.3 ms now.

### Added

- `@ultimat3/action`: `toolGateRevision()` moves whenever `toolGateFor` could answer otherwise.
