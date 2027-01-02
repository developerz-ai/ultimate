### Fixed

- `@ultimat3/ui`: `Select` and `SearchableSelect` show the focus as `Input` does, with a ring. Only their border changed its colour, which is hard to see and shows nothing at all where the reader forces the colours.
- `@ultimat3/ui`: the actions of a `PageHeader` wrap on a narrow screen. They were laid out as wide as one row of them, and at 320 px the page scrolled sideways. A label wider than the screen ends inside it.
- `@ultimat3/render`: the next page inside a modal route starts at its top, and its title is read out, as a page's is. It opened at the place the one before it was scrolled to, and a screen reader heard nothing. The focus is at that top too, or on the page's `autofocus`.
- `@ultimat3/render`: a form refused inside a modal stays where it is read, at the address of its own page. One that posts to another address, such as the first page of a list, took that address, and a reload showed the other page.
