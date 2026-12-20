### Fixed

- `x upgrade`'s `compose-dev-name` codemod no longer renames the dev compose project while docker still holds volumes or containers under the old project `docker`. It refuses with `X_UPGRADE_DEV_VOLUMES_ORPHANED` and prints, with this app's names, the dump, copy and restore commands to move the data first.
- `x kit` and `x upgrade` write the agent kit in the app's own Biome format, so a strict formatter config no longer flags the managed files, and the drift check compares the same bytes the writer wrote. The design-research skill's front matter no longer reads as Markdown to Biome's formatter, which had turned `*` in a permission and a glob into `_`.
- `@ultimat3/entity`'s `$view` reads the `date()` pattern from `@ultimat3/time` rather than keeping a second copy.
- `@ultimat3/testing` e2e driver:
  - `deliverPush` with an explicit `tab` delivers even after a file's context switch failed; a push waiting on a switch counts its `timeoutMs` from the call; a detached tab's push watcher is dropped.
  - The per-test a11y check cannot outlast its budget: a tree read or a final state read that never answers is `X_CDP_TIMEOUT` naming the page.
  - File boundaries after a deploy no longer open a context on the browser being closed, or dispose the new browser's context; the boundaries of consecutive empty files collapse into one switch.
  - An e2e app that exits at boot is judged on its full output, so a port clash is retried rather than reported as a boot failure.
  - `stop()` during `restart()` ends the app once, and the restart is refused with `X_INVARIANT` rather than waiting out its budget; stopping an app no longer leaves its grace timers pending.
- `x upgrade`'s `docs-shipped-guards-promoted` codemod reads the brief as Markdown. It no longer puts rows into an example inside a tilde or ```` ```md ```` fence, into a 4-space-indented code block, or below a `>` quote under the table. It recognises a guard row written without outer pipes, and when the insertion point appears twice, the skip says so instead of saying there is no table.
- The admin jobs overview's "Updated at" stamp shows the date as well as the time, in the reader's time zone.
