### Fixed

- `@ultimat3/testing` e2e driver: `tab.goto()` waits for the new document's load event when the browser's navigate reply names one, and when the reply never comes back at all (the render-process swap that drops it is the ordinary navigation), so a read right after `goto` answers the new page rather than the one being left; a fragment jump still returns without waiting for a load.
