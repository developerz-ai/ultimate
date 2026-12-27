### Added

- `@ultimat3/query`: `from(name, provider, { appliesNodes: true })` says that the function applies `window.nodes` in every read. A `via` scope then goes by its word, where a function that never read one of them has its read refused.
