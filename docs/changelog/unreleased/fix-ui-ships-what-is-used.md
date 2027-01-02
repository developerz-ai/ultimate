### Fixed

- `@ultimat3/ui`: `CommandPalette` and `filterItems` no longer ship the check of a limit they never set. They rank every item, and `rankOptions`, which takes a limit, still checks it. That is 971 bytes less, minified, on a page that holds our error class for something else, and 3.7 kB on one that does not. The order of the matches is the same.
- `@ultimat3/ui`: a page is sent the list of focusable elements, 336 bytes, only if something on it reads that list: `focusTrap`, `focusableWithin` or a component that uses one of them, such as `Toolbar`. One that took `useId` alone was sent it too.
