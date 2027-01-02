### Fixed

- `@ultimat3/http`: a handler or a middleware can `clone()` a request that waited for anything, such as a limiter that asks the database. The server looked at the body of every request to hold `maxRequestBodyBytes`, and on Bun 1.5.0 that look alone made a later `clone()` lock the original: reading it answered 500 with "ReadableStream is locked". A request with a declared length is no longer looked at; the limit holds as before.
