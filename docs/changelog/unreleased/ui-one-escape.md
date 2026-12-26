### Changed

- `@ultimat3/ui`: `CommandPalette` is a combobox over a listbox, as `SearchableSelect` is. Its rows are still `<button>`s with the role `option`, so a test that finds one with `getByRole('button')` asks for `option` now. Tab no longer stops on the active row: focus stays in the field, and Enter there runs it.

### Fixed

- `@ultimat3/ui`: a file picker dismissed inside a `Dialog` no longer closes the dialog. `Drawer` had the same fault.
- `@ultimat3/ui`: a `Dialog` or `Drawer` whose `onClose` leaves `open` true (an upload under way) stays open. Chrome closed it on the second Escape all the same, and it could not be opened again. It is shown again now, with what was typed and the focus where they were, and `onClose` is asked each time. One closed by a `<form method="dialog">` in its body calls `onClose` too, so it opens a second time.
- `@ultimat3/ui`: one Escape closes one layer. Pressed in a `Menu`, a `NativePopover`, a `ConfirmDialog`, a `Dialog` or an open `SearchableSelect` inside a `Popover`, it closed the `Popover` as well, or in place of it. So did one pressed while a native popover opened from inside the `Popover` was open, wherever the focus was; a `popover="manual"`, which no Escape closes, does not hold the key. So did one pressed with the focus nowhere while a second dialog lay over the `Popover`'s own. An Escape that ends an IME composition closes none.
- `@ultimat3/ui`: a `ConfirmDialog`, or a page the router opens as a dialog, over a `Popover` or `Menu` it is not inside has the keys. Escape closed the `Popover` beneath, and Tab did nothing: the confirming button could not be reached by keyboard. Tab also stays in a `Popover` whose last controls a `<fieldset disabled>` disables.
- `@ultimat3/ui`: a `Popover` or `Menu` whose `open` is one field of a larger state no longer moves focus back to its first control each time another field is written.
- `@ultimat3/ui`: two toasts in the same words, each with an action of its own, are two toasts. The second was merged into the first and its action lost, so Undo after deleting two posts brought back the first one only. The same handler under the same label is still one toast.
- `@ultimat3/ui`: the arrow keys of `CommandPalette` say to a screen reader which row Enter will run, and scroll that row into sight. A pointer that lies still where the palette opens no longer picks the row under it.
