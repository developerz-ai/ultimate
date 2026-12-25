### Fixed

- `@ultimat3/render`: Back no longer skips a page that was left while it was still loading. On a slow connection, a link to a `navigation: 'document'` page could take the place of the page it was pressed on in the browser's history.
