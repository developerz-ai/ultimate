### Added

- `@ultimat3/cli`, `@ultimat3/http`: under `x dev` an open tab shows a save by itself. Once the new code
  is served, after a reload or a restart, the page refreshes: a component, a stylesheet, a service, a
  catalog. Until now it stayed as it was until somebody reloaded it.
  - A red build is never shown: the tab stays, the terminal names the code it waits for, and the save
    that repairs it refreshes the tab. A page the save itself broke shows its error overlay, one that
    moved away the 404 page, and both leave it with the repair. In `x dev` the app's own
    `errors/404.html` carries the script for that.
  - A refresh is one `GET`, as by hand: the page is not asked for beforehand, so a token in its address
    is not used up twice.
  - A page with typed text asks first, and so does one whose rich text was only made bold. Its Refresh
    button is off from a save until its build is served, while that is red, and while the server is away. A save to a test file alone refreshes
    nothing, unless it is what turned the build red or green.
  - The server holds three event streams at most, so any number of tabs leaves the browser connections
    to load pages with. A tab that lost its place refreshes when it is shown or focused.
  - Nothing of it is in an `x build` or a container. It is off under `BUILD_ID` and in the app the gate's
    `e2e` step drives, where the tab is a test's. A phone on `x dev --host` is refreshed by hand: `/_x`
    answers this machine only, and a page served elsewhere does not name the script.
  - It is a refresh, so a signal's value is lost.
  - `ServerHooks` has an optional `devHead()`: markup for the end of the error overlay's `<head>`.
    A production process never calls it.
