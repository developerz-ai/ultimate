### Changed

- `@ultimat3/pwa`: after a release the service worker takes each precached file whose url names its content from the build before, where that build's cache still holds it, and downloads the others only. It fetched every one again, past the browser's own cache.
- `@ultimat3/cli`: the script that registers the service worker is `async`. It was `defer`, and a page's islands waited for it: a whole round trip on a slow line, for a file that does nothing before the page has loaded.
