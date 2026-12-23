### Security

- `@ultimat3/ui`: `<Markdown>` parses headings, list items, fences, table delimiters and bare addresses in one pass, and one body can add at most 16,384 empty cells filling short table rows. The YAML and HTML highlighters read a long run once. A crafted body of tens of kilobytes could hold the process for seconds.
- `@ultimat3/core`: `probeImage` reads an SVG's `width` and `height` in one pass. A 60 KB file could hold the process for seconds.
- `@ultimat3/http`: a response that sets a cookie is `private`, whatever its route declared. An anonymous request that started a session was offered to shared caches with its cookie. Like every private response, it is sent uncompressed.
- `@ultimat3/http`: a `cache-control` a handler writes on the request context is reviewed like one it writes on its response, and directives addressed to a CDN (`CDN-Cache-Control`, `Surrogate-Control`) are dropped from an answer that is private.
- `@ultimat3/storage`: XML that names an entity it does not declare under a document type is refused as a page. A browser that ships the document type's entities could read a namespace there that the content-type check did not.
