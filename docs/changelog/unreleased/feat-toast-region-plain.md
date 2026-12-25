### Added

- `@ultimat3/ui`: `drawToasts(region, { store, dismissLabel })` keeps a server-drawn `<Toaster>` on its
  `toastStore()` with no Solid. The toasts, their buttons, the live region and the pauses are the
  same; an island that only shows toasts loads about 7.5 kB in place of a UI runtime.
