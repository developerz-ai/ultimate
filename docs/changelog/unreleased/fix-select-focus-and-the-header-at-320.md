### Fixed

- `@ultimat3/ui`: `Select` and `SearchableSelect` show the focus as `Input` does, with a ring. Only their border changed its colour, which is hard to see and shows nothing at all where the reader forces the colours.
- `@ultimat3/ui`: the actions of a `PageHeader` wrap on a narrow screen. They were laid out as wide as one row of them, and at 320 px the page scrolled sideways.
- `@ultimat3/render`: the next page inside a modal route starts at its top, and its title is read out, as a page's is. It opened at the place the one before it was scrolled to, and a screen reader heard nothing. A refused form stays where it is.
