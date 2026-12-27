### Fixed

- `@ultimat3/ui`: a toast on a page with a bar at the edge of the window (a sticky header, the phone's
  bottom bar) could raise the browser's "ResizeObserver loop completed with undelivered
  notifications" error event. It moved nothing on the page, but an app's error reports listed it.
