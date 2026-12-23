### Changed

- `@ultimat3/render`: an island that mounts through `mountOver` keeps what the visitor typed, picked, ticked, focused, opened or scrolled before it mounted. +2.2 kB per island.
- `@ultimat3/render`: under `navigation.client`, a form in flight is submitted once however often it is clicked. Typed text survives a refusal, an ended session, a lost network and a modal closed by mistake, never a password, hidden, file or `autocomplete="off"` field. A POST nobody answered keeps the page and says so beside the form. +4.2 kB on the router.
- `@ultimat3/cli`: a route rendering two or more Solid islands built apart downloads Solid once, each island keeping its own instance: about 34 kB less per such route (#1773). Not on `navigation.client` surfaces; `islands.vendorSolid: false` opts out, and `@ultimat3/core` reads an undeclared one as `undefined`.
