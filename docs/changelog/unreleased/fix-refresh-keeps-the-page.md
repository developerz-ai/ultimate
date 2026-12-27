### Fixed

- `@ultimat3/render`, `@ultimat3/pwa`: a `refresh()` or `scheduleRefresh()` whose request fails keeps
  the page on screen. Behind a service worker the failure came back as an answer, so a moment without
  a network replaced the page with "You are offline", or was a full reload: what the visitor had typed,
  the scroll and every island's state were lost. The router now sends
  `x-ultimate-refresh: 1` beside its `soft` for it, the worker answers that with its `503` (the offline page of a worker from before this
  release is told by its address), and a refresh
  answered with a `429` or a `5xx` ends quietly, as one with no answer always did, also behind a redirect. A page the visitor
  asks for is unchanged: offline it is the offline page.
- `@ultimat3/render`: a `scheduleRefresh()` that failed is asked for again after 15 to 20 s, until one
  lands. It was dropped, so a page kept showing old data until the next change. The router's own
  `refresh()` answers `'failed'` where it said `true`.
