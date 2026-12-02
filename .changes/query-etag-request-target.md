### Fixed

- A declared read's ETag (`query({ etag: true })`) now hashes the request target (method, path and query string) beside the actor and the body: one caller's validator for one input (a project, a tenant, a page) never answers 304 for another input whose bytes happen to match.
