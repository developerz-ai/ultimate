### Fixed

- `@ultimat3/cli`: an uncaught error in one island no longer freezes the other islands of its route. It is reported once and the island draws again on its next good value. +5.9 kB on routes whose islands are one group.
- `@ultimat3/cli`: a lone island's `import()` is a file fetched when asked for, no longer inlined, and no deferred chunk is preloaded.
- `@ultimat3/ui`: `SearchableSelect` keeps a pick made before it mounted.
- `@ultimat3/http`: an empty box in a native form is `null` for a member that takes null and absent for an optional or defaulted one, not a 400.
- `@ultimat3/cli`: `X_NATIVE_FORM_UNANSWERED` reads every component of the app, not `page.tsx` alone (a warning).
- `@ultimat3/http`: a signed-out visitor who posts a form comes back after signing in to the page the form was on, not to the form's own URL.
- `@ultimat3/http`: a browser navigation whose `Accept` names no type gets the page, not a problem document.
- `@ultimat3/render`: CSS modules rename correctly around quoted `url()`, `@scope`, escapes and `:global()` lists.
- `@ultimat3/render`: a click made the moment a modal closes opens the next one. The browser's `hashchange`, a task after its `popstate`, closed the new frame and dropped the click.
