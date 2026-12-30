### Highlights

- **A scraper follows a site into a new tab, and a dialog no longer hangs it.** `page.popup()` is the tab a click opened, `page.dialogs()` is what an `alert` said, and a click that loads the next page is not mistaken for a dead browser.

### Added

- `@ultimat3/scraping`: `await using tab = await page.popup()` is the tab the last click, key or navigation opened, as a page of its own: every verb, the same cookies, host rules and secrets. Offline it is a click on an `<a target="_blank">`, or one a recording's `popups` names ([Tabs a site opens](https://github.com/developerz-ai/ultimate/wiki/Scraping#tabs-a-site-opens)).
- `@ultimat3/scraping`: `page.answerDialogs({ confirm: 'accept', prompt: { accept: 'Ada' } })` and `page.dialogs()`. An `alert` is accepted and a question gets no until the run says otherwise ([Dialogs](https://github.com/developerz-ai/ultimate/wiki/Scraping#dialogs)).
- `@ultimat3/scraping`: `scrape({ failureLevels: { X_SCRAPE_AUTH_FAILED: 'warn' } })` sets how loud a failure's log line is, by code ([The line a failed run writes](https://github.com/developerz-ai/ultimate/wiki/Scraping#the-line-a-failed-run-writes)).

- `@ultimat3/testing`: `await failureOf(call)` is the error a call was refused with, and fails the test when the call answered; `await until(() => done)` waits for a condition, bounded, in place of a guessed number of ticks ([how](https://github.com/developerz-ai/ultimate/wiki/Testing#what-a-call-was-refused-with-and-waiting-for-a-condition)).
- `@ultimat3/testing`: `entityDriverConformance` asks a driver for the `none` hop, `aggregateBy` and `countDistinct`, and `authAdapterConformance` for an org's keys and, where the adapter has `replaceSecondFactor`, that of ten enrolments at once one is written. A driver of your own that breaks one is told in a `test warning` and stays green until the next major.
- `@ultimat3/testing`: `jobDriverConformance` asks a driver that has `holderIds` or `behind`, both new in this release, what each answers for a job that waits, runs, has ended or is not there. A driver without them is not asked.
- `@ultimat3/testing`: `transportConformance` asks how long a member lasts, and `cacheTierConformance` whether an entry expires. Told in a `test warning` too.
- `@ultimat3/testing`: a test says so when a mock answered a redirect that the real `fetch` would have followed ([the lines](https://github.com/developerz-ai/ultimate/wiki/Testing#a-warning-on-a-green-test)).
- `@ultimat3/testing`: a user of `fakeSamlIdentityProvider` takes `sessionNotOnOrAfter`, when the IdP's session for them ends.

### Changed

- `@ultimat3/scraping`: a failed run is one line, `scrape.failed`, which now also names the step it was in. `scrape.step.failed` says the same and is written at `debug`.

### Fixed

- `@ultimat3/testing`: a call to `mockFetch` honours its `signal`. It was answered though it had been aborted, and a mock that never answers held the test past the code's own deadline.
- `@ultimat3/scraping`: a read sent while a click loads the next page is asked again of that page. It ended the run as `X_SCRAPE_BROWSER_UNREACHABLE`, 54 times in 60 on a real Chrome. `evaluate()` is still sent once, and its error says the page navigated.
- `@ultimat3/scraping`: an `alert`, `confirm` or `prompt` no longer holds the page until the watchdog ends the run.
- `@ultimat3/scraping`: after a site opened a tab, the next click on the page it came from no longer hangs.
- `@ultimat3/scraping`: stopping a run ends the page load or the download it is waiting for. It held the worker and the browser until that wait ran out by itself.
- `@ultimat3/scraping`: a run whose browser never opened writes `scrape.failed` too, with `step: 'open'`.
- `@ultimat3/scraping`: a run somebody stopped, or a deploy cut short, writes `scrape.failed` at `info`, not `error`.
- `@ultimat3/testing`: two checks of `entityDriverConformance` compared a stored timestamp with a later one, so a driver proved without the frozen clock failed at random.
