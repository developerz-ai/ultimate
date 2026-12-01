### Fixed

- `x design research` and `ui.research` judge every reference before loading `@ultimat3/ui`: a refused URL answers at once instead of waiting on the package's cold import, and a run imports it at most once, when its first page is captured (#1577).
