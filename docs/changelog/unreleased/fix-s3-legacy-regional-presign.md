### Fixed

- `@ultimat3/storage`: uploads to legacy hyphenated AWS S3 endpoints use the endpoint's region without requiring manual region configuration. Size-bound upload URLs still bind `Content-Length`.
