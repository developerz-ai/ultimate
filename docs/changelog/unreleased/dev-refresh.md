### Added

- `@ultimat3/cli`, `@ultimat3/http`: under `x dev` an open tab shows a save by itself. Once the new code
  is served, after a reload or a restart, the page refreshes: a component, a stylesheet, a service, a
  catalog. Until now it stayed as it was until somebody reloaded it.
  - A red build is never shown: the tab stays, the terminal names the code it waits for, and the save
    that repairs it refreshes the tab. A page the save itself broke shows its error overlay, and leaves
    it with the repair.
  - A page with typed text asks first, and so does one whose rich text was only made bold. A save to a test file alone refreshes nothing, unless it
    is what turned the build red or green.
  - The server holds three event streams at most, so any number of tabs leaves the browser connections
    to load pages with. A tab past the third refreshes when it is looked at.
  - Nothing of it is in an `x build` or a container. It is off under `BUILD_ID` and in the app the gate's
    `e2e` step drives, where the tab is a test's. A phone on `x dev --host` is refreshed by hand: `/_x`
    answers this machine only.
  - It is a refresh, so a signal's value is lost.
  - `ServerHooks` has an optional `devHead()`: markup for the end of the error overlay's `<head>`.
    A production process never calls it.
