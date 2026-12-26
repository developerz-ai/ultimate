### Added

- `@ultimat3/seo`: `buildFeed()` takes one address per format, `feedUrls: { rss, atom, json }` beside `feedUrl`, and each document names its own. With the one string, the Atom and the JSON document gave the RSS file as their address, and a reader that follows it landed on another format. `feedUrl` is still a string and the address of every document that `feedUrls` leaves out, so an app that publishes one format changes nothing. The new type is `FeedUrls` (#1905).

### Fixed

- Wiki: the feeds of "routes tagged as feed items" never existed, and the page no longer promises them. It shows `buildFeed()` behind both doors instead: three plain routes in the running app and the same three files in the static export, from one module (#1905).
- `@ultimat3/storage`: the local disk says that it may not read an object, where it said that there is none. `exists()` answered `false`, and `get()`, `stream()`, `streamRange()` and `retentionOf()` answered `X_STORAGE_NOT_FOUND`, for a file in a directory this process may not enter: wrong permissions after a restore looked like lost data. All of them are `X_STORAGE_READ_FAILED` now, as on s3 (#1930). `stream()` and `streamRange()` open the file before they answer: one this process may not read gave a stream, and the bare `EACCES` came once the response had begun.
- `@ultimat3/storage`: on the local disk, `delete()` of an object under a retention or a legal hold removed its bytes when the lock could not be read, and then reported a failure. A lock that cannot be read refuses the delete. For the same reason `get()`, `stat()`, `copy()` and `list()` refuse an object whose file under `.meta/`, which holds its type and metadata, cannot be read; they answered `application/octet-stream` and no metadata.
- `@ultimat3/storage`: on the local disk, `delete()` of a key under another object (`a/b` where `a` is stored), or of a name longer than a file may have, is done already, as for any absent key. It was `X_STORAGE_DELETE_FAILED`.
