### Added

- `@ultimat3/cli`: `x build --record-lastmod` writes each page's git date to `apps/web/.sitemap-lastmod.json` and builds nothing. It is the step before an image `x` does not build: with `docker/build-push-action`, `seo.sitemap.lastmod: 'git'` gave its pages no `<lastmod>`. Give the action `context: .`, or it clones the repository without the file. A shallow clone is refused, and so is a page whose `git log` fails (#1968).
- `@ultimat3/cli`: `x build --target static` prints how many files a first visit fetches ahead (`data.precached`). The warning at 5 MB never told: 43 small documents stay far below it (#1951).

### Changed

- `@ultimat3/cli`, `@ultimat3/pwa`: the service worker fetches ahead only what the precached pages and the offline document are drawn with. It took every surface's stylesheet and every framework script, the staff's included, for a visitor who read one public page. The rest is kept at a page's first request, and the page that installed the worker is kept with its stylesheet, so it opens offline as it looked (#1953).

### Fixed

- `@ultimat3/cli`: the offline document is fetched ahead in every routed locale, also when its route says `offline: 'runtime'`. `/en/offline` waited for a visit nobody makes, and an English visitor without a connection got the default locale's page.
- `@ultimat3/pwa`: an island fetched ahead opens offline in an app with a CORS policy too. The server then answers `vary: origin`, a module asks with an `Origin` and the worker's own request had none, so the copy on the device was passed over: online it was downloaded again, offline the island stayed dead.
- `@ultimat3/pwa`: a page whose body never ends no longer keeps the worker from storing the pages visited after it, and offline nobody waits for it longer than two seconds. Without a connection a page that was not on the device showed nothing at all, not even the offline document.
- `@ultimat3/pwa`: in an app with `personalPages: 'last-member'`, the first answer for another member removes the pages kept for the one before. They went only once the new member's page had been stored, so when that page broke off on its way, or its body never ended, offline still showed the member before on a shared device. An offline read under way as that answer arrives, or as `clear-pages` does, gives the page out no more either. An answer asked for before the present member signed in brings nothing back any more, nor does one asked for before `clear-pages`, also when the same member has signed in again by then, and one open page no longer keeps the member's next pages from being stored. All of it holds as well after the browser has stopped and started the worker, which notes on the device whose pages it keeps. With no such note, offline shows the offline document. An app without this setting never kept such a page.
