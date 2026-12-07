### Added

- `meta.refresh: { seconds, url? }` on a route renders `<meta http-equiv="refresh">` in the head, so a page can poll a short server-side process with no script; `url` must be a path on the app's own origin, anything else is `X_SEO_REFRESH_INVALID`. `/admin/jobs` declares its 30-second re-read this way instead of a tag in its body (#1627).
