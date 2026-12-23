### Fixed

- `@ultimat3/scraping`: the HTTP leg reads a page in its own charset, and a nameless cookie no longer fails `cookies()`, `session()` and every request.
- `@ultimat3/scraping`: `robots.txt` is read as RFC 9309's own examples are.
- `@ultimat3/scraping`: `X_SCRAPE_SECRET_EXPOSED` names `page.html()`.
- `@ultimat3/mail`: a long non-ASCII subject folds under 76 columns, and no header line that can be folded passes 998.
- `@ultimat3/mail`: stray characters or a list footer in a base64 body no longer refuse an inbound message, an address drops its comments, and `List-Unsubscribe-Post` is sent only beside an `https:` link.
- `@ultimat3/seo`: sitemap, canonical and feed URLs are escaped, and relative feed links and images are made absolute.
- `@ultimat3/core`: an error monitor that is away is logged on failures 1, 2, 4, 8, … and once when it answers again, not once per event.
