### Fixed

- `@ultimat3/render`: dismissing a file picker in a page that opens as a dialog (`navigation: 'modal'`) no longer closes the page. The picker's `cancel` event bubbles, and the router took it for the dialog's own.
