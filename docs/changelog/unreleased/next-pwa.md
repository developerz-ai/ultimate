### Fixed

- `@ultimat3/pwa`: an `isr` or public `ssr` page that says `offline: 'network-only'` is the offline document without a connection. Visited before, it could still open, out of the browser's own cache, which the worker's request was answered from. A route whose own `cache` sets `maxAgeSeconds` may still be answered by the browser for that long (#2021).
