### Added

- `@ultimat3/cli`: `x build --record-lastmod` writes each page's git date to `apps/web/.sitemap-lastmod.json` and builds nothing. It is the step before an image `x` does not build: with `docker/build-push-action`, `seo.sitemap.lastmod: 'git'` gave its pages no `<lastmod>`. Give the action `context: .`, or it clones the repository without the file. A shallow clone is refused (#1968).
- `@ultimat3/cli`: `x build --target static` prints how many files a first visit fetches ahead (`data.precached`). The warning at 5 MB never told: 43 small documents stay far below it (#1951).

### Changed

- `@ultimat3/cli`, `@ultimat3/pwa`: the service worker fetches ahead only what the precached pages and the offline document are drawn with. It took every surface's stylesheet and every framework script, the staff's included, for a visitor who read one public page. The rest is kept at a page's first request, and the page that installed the worker is kept with its stylesheet, so it opens offline as it looked (#1953).
- `@ultimat3/cli`: `x new` and `x g route --surface site` write `offline: 'runtime'`. With `'precache'`, copied from page to page, every visitor fetched every page of the site, once per language. `x g route offline --surface site` still writes `'precache'`. Your pages keep what they say (#1951).

### Fixed

- `@ultimat3/cli`: the offline document is fetched ahead in every routed locale, also when its route says `offline: 'runtime'`. `/en/offline` waited for a visit nobody makes, and an English visitor without a connection got the default locale's page.
- `@ultimat3/pwa`: an island fetched ahead opens offline in an app with a CORS policy too. The server then answers `vary: origin`, a module asks with an `Origin` and the worker's own request had none, so the copy on the device was passed over: online it was downloaded again, offline the island stayed dead.
