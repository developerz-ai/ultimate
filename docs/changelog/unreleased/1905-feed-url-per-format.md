### Fixed

- `@ultimat3/seo`: `buildFeed` extends `feedUrl` to accept a complete `{ rss, atom, json }` object alongside the existing partial `feedUrls` override. A supplied `feedUrls` member takes precedence, otherwise each format uses its corresponding `feedUrl` member or the legacy string. Existing strings retain the same self address in all three formats. The route guide now shows explicit runtime GET routes and static file publication instead of claiming feeds are generated from tagged routes (#1905).
