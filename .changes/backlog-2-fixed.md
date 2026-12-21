### Fixed

- `x upgrade` run from an app in a subfolder edits Bun pins only under the app. A pin in an ancestor folder or the repository's `.github/` is listed in `bun.manual`, and other folders are left alone (#1812).
- The `runtime-pin` codemod moves the `bun` line of `.tool-versions` and an `@types/bun` pin below the scaffold's (#1814).
- A run whose every test skipped names only the services the test stack starts; a test needing a service the scaffold doesn't run says to add one rather than offering a start command that cannot help.
- `islands.vendorSolid` builds on Solid 2. It re-exports only the Solid names the islands import by name (an import it cannot read by name, such as a namespace import, takes the whole package; 51.7 KB on the reference app, was about 180 KB, and no longer an ambiguous `heldRead`), linked after every group is built, so a cached group never names a stale vendor (#1773).
