### Added

- `@ultimat3/core`, `@ultimat3/cli`: `islands.minChunkSize` in `app.config.ts`, 0 by default. In a split build, a shared chunk of fewer source bytes than this is folded into one that is loaded wherever it is, when its modules run nothing at the top level, so a page can ask for fewer files. On the example app with `sharedChunks: true` and 16,384, `/feed` goes from 21 scripts to 17 for 1,404 B more. Set it where requests are what costs, not to save bytes. Without it every file is byte for byte what it was (#1956).

### Changed

- **`@ultimat3/cli`: the MCP tool `docs.search` no longer hands an agent a whole long wiki page.** A page over 24,000 characters is answered with its opening, `truncated: true` and `sections`, the topic of every section; each of them, asked for by name, is answered whole. What an opening over the limit has left is on that list too (`wiki.Upgrading#opening-2`). `Upgrading` was 688 kB, about 170,000 tokens, and is 32 kB. `x docs` in a terminal prints the page whole, as before.

### Fixed

- `@ultimat3/cli`: `x build` and the `budgets` step no longer say that a page was weighed without an island it does show. A route with two Solid islands loads a form of each that shares one Solid, and the weighing looked for the other form. An island the page really left out is still named, now at the bytes of the form the page would load (#1974).
- `@ultimat3/cli`: `x docs Upgrading` opens that wiki page, as `x docs wiki.Upgrading` does. Any page's exact name works; every other word is still a search. The dev MCP's `docs.search` runs the same command (#1975).
