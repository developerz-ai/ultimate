### Added

- `@ultimat3/core`: a `redactValues` matcher can be for one kind of value. `kind: 'text'` masks `"1650"` and
  leaves the number `1650`, so a pattern for short answers no longer hides durations and counts; `kind: 'number'`
  is the reverse, and takes a bigint too. Without `kind` a matcher rewrites both, as before, and `when` is asked
  as before. The type is `RedactValueKind`.
  [Observability](https://github.com/developerz-ai/ultimate/wiki/Observability)
- `@ultimat3/core/adapter`: `pidNumbering()` says where this process's pid means something: this boot of the
  machine and its PID namespace, or `undefined` where the system names neither (Windows). The dev lock, the
  test databases and the browser profiles each had a copy; what they write is unchanged.

### Changed

- `@ultimat3/storage`: `streamRange()` on S3 is one signed GET with no HEAD before it. It was a HEAD and then a
  GET, for every seek of a player. A HEAD follows only where that answer leaves the size unsaid: a `206`
  shorter than asked whose `Content-Range` ends in `/*`, or a `416` that gives none (S3's does). A short `206` whose
  object was written over before that HEAD is `X_STORAGE_READ_FAILED`. A disk given a `client` of its own still asks for
  the size first, unless the read is pinned to an `etag`.

### Security

- `@ultimat3/core`: a record with a `toJSON` of its own no longer writes a masked field in clear, in a log line, a
  failure bundle or an error report. The copy was masked and kept the function, and JSON asked that for the
  record as it was. A class that has `toJSON` on its prototype was never concerned.

### Fixed

- `@ultimat3/storage`: `streamRange()` on S3 without `{ etag }`, asked to read past the end of an object that
  was replaced by a longer one at that moment, ended where the old object did. It ends where the object it
  reads does. To be refused instead when the object changed, pass the `etag`, as before.
- `@ultimat3/storage`: on S3, `get()` and `stream()` refuse a `206` they did not ask for. The part was handed
  over as the whole object. A `Content-Range` that runs past the size it names is refused too. Both are
  `X_STORAGE_READ_FAILED`.
- `@ultimat3/storage`: a body from S3 that breaks off while it is streamed ends in `X_STORAGE_READ_FAILED`. The
  reader got the connection's own error, with no code and no fix.
- `@ultimat3/storage`: `stream()` on a disk given a `client` of its own asks `exists()` and not `stat()`, as it
  did before 33.5. A fake whose `stat()` is not written could no longer be read from.
- `@ultimat3/core`: `otlp queue overflow recovered` is logged once the export queue has room. It was logged
  after one quiet interval, with the collector still hanging and the queue still full.
- `@ultimat3/core`: spans and log records dropped while a shutdown waits for the collector are counted in
  `otlp_dropped_total` and logged. The process's last metrics export may have left by then: the log line is the
  one to look for.
- `@ultimat3/core`: failure capture no longer throws on a value that cannot be read: a getter that throws, or a
  `DataView` whose buffer was transferred. With capture on, the request being recorded failed for it. The
  bundle says `a value that cannot be read` in its place. An item of a list that cannot be read costs that item
  and not the list, in a log line as well.
- `@ultimat3/core`: `pwa.startUrl`, `pwa.scope`, icon sources and offline fallbacks refuse every path that names
  a host. `//x.invalid/…` passed, because that is the host the check itself resolves against.
