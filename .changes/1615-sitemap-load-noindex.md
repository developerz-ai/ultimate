### Fixed

- `/sitemap.xml` no longer lists a `site/` route with a `load` whose `meta` says `robots: { index: false }` without reading its data: such a `meta` is read without running `load`. A `meta` that reads its data is still not guessed at (#1615).
