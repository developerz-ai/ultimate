### Fixed

- `@ultimat3/render`: a page that re-reads itself with `scheduleRefresh()` shows the change on a slow
  line too. An answer that took longer than 150 ms was refused because of the refresh's own progress
  mark, then asked for again about every second, so such a page never updated (#1997). A background
  refresh no longer sets `data-x-navigating`, so nothing on the page says it is loading while the
  visitor waits for nothing. `refresh()` and every navigation set it as before.
