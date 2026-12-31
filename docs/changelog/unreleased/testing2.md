### Added

- `@ultimat3/testing`: `storageDriverConformance` asks that `stat()` and `get()` tell the `metadata` and `cacheControl` a file was stored with. A disk of your own that does not is told in a `test warning` and stays green until the next major.

### Fixed

- `@ultimat3/testing`: two test runs at once on one Postgres, two checkouts, two agents or two containers, no longer take each other's databases. Both number their workers from 1, and the second run dropped what the first one was using ([how](https://github.com/developerz-ai/ultimate/wiki/Testing#parallel-by-database-clone)).
- `@ultimat3/core`: `sweepProbeDatabases()` drops what a killed run left under `bun test` too. It read the clock the test preload stops, so every leftover was nought minutes old and stayed on the server.
- `@ultimat3/scraping`: a worker that was killed no longer leaves the browser's profile, with the cookies of the session in it, on the disk for good. The next browser started in the same container, or on the same machine when there is none, removes it; a container restarted on the same files leaves it ([what a browser leaves behind](https://github.com/developerz-ai/ultimate/wiki/Scraping)).
- `@ultimat3/scraping`: a run stopped while its browser is still starting ends at once. A Chrome that hung as it started held the worker for three minutes, and a stopped run then went on to do its work.

- `@ultimat3/scraping`: `download()` answers the file of the tab it is called on. After a click in a tab the site had opened, the page it came from took that tab's file.
- `@ultimat3/scraping`: a tab that loads slowly is no longer handed to a later click's `page.popup()`.
- `@ultimat3/scraping`: `http.request()` and `page.session()` work when the page never loaded, or has no `localStorage` for another reason. They failed with `X_SCRAPE_BROWSER_UNREACHABLE`, and the run was retried on a new browser with a new login.
- `@ultimat3/scraping`: two tabs from one click come from `page.popup()` in the order they opened. The one that loaded first came first.
- `@ultimat3/scraping`: `download()` finds a file that a script made in a tab or a frame of another origin, and one whose tab has closed since.
- `@ultimat3/scraping`: `page.answerDialogs()` is obeyed when the launcher answers dialogs of its own. The launcher's answer came first, and `page.dialogs()` listed the other one.
- `@ultimat3/scraping`: a run stopped while a browser opens ends, and a rented browser is handed back, when that browser does not close either.

### Security

- `@ultimat3/scraping`: a scraped site that asked for a password was sent the user and password of the `egress` proxy. Only the proxy is, now. **If you scrape through a proxy with a password and a site you do not trust, change that password.**
- `@ultimat3/scraping`: a site could redirect `http.request()` to `s3://bucket/key`, which Bun opens with the worker's own `AWS_*` keys. The HTTP leg opens `http:` and `https:` addresses only, else `X_SCRAPE_HOST_BLOCKED`.
- `@ultimat3/scraping`: in a browser started by `localBrowser()` or `pdf()`, a page's WebSocket and what it has loaded ahead of a click (`speculationrules`) reach no host off `allowHosts`. A rule such as `shop*.test`, which lists no host, opens none there. With `'*'`, `remoteBrowser()` or an exit they still do ([which session holds what](https://github.com/developerz-ai/ultimate/wiki/Scraping#robots-hosts-rate)).
- `@ultimat3/scraping`: a declared secret in an address no longer reaches the error a run ends with, and from there the log, the dead letter and a `recover` hook. In a run that holds a secret the hook and the job are handed the error said again from redacted text: a `ScrapeError` or an `UltimateError` as one, any other as an `Error` with its name, message, cause and `code` ([the list](https://github.com/developerz-ai/ultimate/wiki/Scraping#secrets)).
- `@ultimat3/scraping`: `page.answerDialogs()` with a `Secret` refuses a later screenshot, as typing one into a field does.
- `@ultimat3/scraping`: a `Secret` the run made itself is redacted once a site was told it, and a console line, address, page error or dialog cut at 4,000 characters no longer keeps the first half of a secret. Of two secrets that overlap, neither leaves its end.
- `@ultimat3/scraping`: a declared secret is redacted in each form an address, HTML or JSON gives its characters. `hunter2/with space` in an address stayed readable as `hunter2/with%20space`, and so did a value with a quote in JSON, one in an address inside another address, and one in a `Basic` header ([what is found](https://github.com/developerz-ai/ultimate/wiki/Scraping#secrets)).
- `@ultimat3/core`: a host rule admits web addresses only, `'*'` included. `chrome://version` was opened by a scrape under `'*'`, and `javascript:` with a line break or a space hidden in it passed as a listed host. `x shot` and `x design research` hold the page's WebSockets to their hosts too.
