### Fixed

- `x design research` and `ui.research` import `@ultimat3/ui` only after their first successful capture, and not at all when no page is captured: a refused or unreachable reference answers without waiting on the package's cold import, and a run imports it at most once (#1577).
