### Security

- `@ultimat3/storage`: the content-type check on an uploaded file or a mail attachment reads the body once. A crafted body of tens of kilobytes could hold the process for seconds.
- `@ultimat3/storage`: a document type declaration can no longer hide the SVG namespace from that check, so such a body is refused where SVG is refused.
- `@ultimat3/ui`: `<Markdown>` parses headings, table delimiters and bare addresses in one pass, and one body can add at most 16,384 empty cells filling short table rows. The YAML and HTML highlighters read a long run once.
- `@ultimat3/core`: `probeImage` reads an SVG's `width` and `height` in one pass.
- `@ultimat3/http`: a response that sets a cookie is `private`, whatever its route declared. An anonymous request that started a session was offered to shared caches with its cookie. Like every private response, it is sent uncompressed.
