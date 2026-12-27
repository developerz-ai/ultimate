### Fixed

- `@ultimat3/ui`: a `Dialog` or `Drawer` that leaves the page while it is open calls no `onClose` any more. Closed on the way out, so that the browser gives the focus back, its `close` event came a moment later and asked the owner, who then closed the dialog that had taken its place.
