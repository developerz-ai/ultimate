### Fixed

- `@ultimat3/seo`: `buildFeed()` takes one address per format, `feedUrls: { rss, atom, json }`, beside `feedUrl`, and each document names its own. With one address for three files, the Atom and the JSON document gave the RSS file as theirs, and a reader that follows it landed on another format. A format left out has `feedUrl`, so an app that publishes one changes nothing. The wiki said that feeds are made from tagged routes, which nothing does: it shows now how the app serves them and writes them in its static export (#1905).
