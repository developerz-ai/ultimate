### Changed

- `@ultimat3/scraping/cdp`: a Chrome the framework starts, for `pdf()`, `x shot` and the e2e tests, no longer
  downloads some 41 MB from Google in its first half minute, most of it a language model nobody asked for.
  It is half a megabyte now. That download also made Chrome take a fast connection for a slow one, and a page
  that reads `navigator.connection` was told `2g`. `localBrowser()` with puppeteer never had it.

### Fixed

- `@ultimat3/scraping`: `page.popup()` keeps to the click it came after. A call still waiting when you click
  again no longer misses the tab of the first. Where the first opened none it answers the second's, as before,
  so a call may be made before the click that opens the tab.
- `@ultimat3/scraping`: a tab that closes while the browser is asked which tab it is, is not handed out.
- `@ultimat3/scraping`: `page.popup()` in a run that was stopped ends with the stop, and no longer takes a tab
  that nobody will read or close.
- `@ultimat3/scraping`: with a browser that does not report its tabs, as some providers' do not, `page.popup()`
  answers them in the order they opened, never one that has closed, and a click on the page behind a new tab
  no longer hangs.
- `@ultimat3/scraping`: a file from a tab that closed at once goes to the page that opened the tab, not to the
  first page of the session.
- `@ultimat3/scraping`: a `step.sleep` or `step.waitForEvent` in a scrape is no failure: `recover` is not called
  for it, and no `scrape.failed` line or failure page is written.
- `@ultimat3/scraping`: `onSettled` is told the `usage` of a run whose browser never opened.
- `@ultimat3/scraping`: a page of your own driver is never written to. A frozen one, or one that keeps a verb's
  state in a private field or behind a getter, threw before the run began or at the call.
- `@ultimat3/scraping`: a browser profile whose owner's note was cut off while it was written is left alone at the
  next launch. What there was of the process id could be a dead one's, and the profile was removed in use.
- `@ultimat3/scraping`: `tab.close()` never throws, also where your own driver's `close()` does before it has a
  promise.
- `@ultimat3/scraping`: `answerDialogs()` is heard with a launcher that cannot say how many listen for dialogs:
  its own answer came first, and was no.
- `@ultimat3/scraping`: `allowHosts: ['*', 'app.localhost']` reaches `app.localhost` by WebSocket as well.
- `@ultimat3/scraping`: offline, what a test typed into the page of a `target="_blank"` link goes with the tab
  that `popup()` hands out.

### Security

- `@ultimat3/scraping`: a secret is found in more of the ways a page writes it, and never missed for what stands
  before it: every name of HTML (`caf&eacute;`), every escape of a script (`\'`, `\x27`, `\v`, `\0`, `\47` in octal,
  a line that goes on in the next), the `\27 ` of a style and of `CSS.escape()`, `%E9` of a page from before UTF-8,
  `escape()`, and `100%41caf%C3%A9` for `41café`. A `+` in a secret is a plus, so `abcd ef` stays readable
  beside the secret `abcd+ef`, and a text that was redacted once is not redacted again. An escape that had only
  a part of itself escaped again is read too, `ab%%34%31xyz` for `abAxyz`, up to three readers deep. In base64 the
  character in front of the value that holds some of its bits goes however long it is written. Not found: a value
  with markup or a line break inside it, in hex, hashed, or escaped deeper than that.
  [Secrets](https://github.com/developerz-ai/ultimate/wiki/Scraping#secrets)
