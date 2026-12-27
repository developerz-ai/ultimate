### Added

- `@ultimat3/core`, `@ultimat3/cli`: `islands.minChunkSize` in `app.config.ts`, 0 by default. In a split build, a shared chunk of fewer source bytes than this is folded into one that is loaded wherever it is, when its modules run nothing at the top level, so a page can ask for fewer files. On the example app with `sharedChunks: true` and 16,384, `/feed` goes from 21 scripts to 17 for 1,404 B more. Set it where requests are what costs, not to save bytes. Without it every file is byte for byte what it was (#1956).
