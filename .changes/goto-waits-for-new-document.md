### Fixed

- `@ultimat3/testing` e2e driver: `tab.goto()` waits for the new document's load event when the browser's navigate reply names one, and when the reply never comes back at all (the render-process swap that drops it is the ordinary navigation), so a read right after `goto` answers the new page rather than the one being left. A fragment jump skips that wait and still runs the usual settling step.
- `tab.goto()` rejects with `X_CDP_TIMEOUT` when no load fires inside the budget and the tab still shows the old document. It no longer passes on the page being left. A document that did commit but loads slowly still settles as before.
