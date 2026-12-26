### Added

- `@ultimat3/cli`: `x g sign-in --password` writes the first person who can sign in, a development seed (`packages/db/seeds/sign-in.ts`), and ends with the lines to paste, in order, down to the address and the password to type. The lines migrate before they seed, so they work in a fresh clone too, and each does nothing where it is done; an `x dev` that was running is started again on its own port. An address that has an account already keeps it and its password: the seed says `1 already stored`. It ended at the number of files, and every try on the page it had written was a 401, since nobody had an account. The seed refuses production, and where the environment does not run it the command names no lines and no person; the wiki's Auth page has the seed for the first person there.
- `@ultimat3/cli`: `x docs` answers a question about signing in: `sign-in` and `log in` are read as one word, and a question that is a command line (`x g sign-in`, `x tasks run`) is answered by the page that says to run it. The wiki has a heading for the sign-in page and one for the first user.

### Changed

- `@ultimat3/cli`: a page `x g resource` writes says in its header that its list is read once per request, and names the command, the hook and the cost of a live one (about 100 kB more JavaScript).
- `@ultimat3/cli`: the form of a new resource puts each control in `@ultimat3/ui`'s `Field`: the visible label is the control's name, and a hint or an error added later is read out with it. The budget of a new page is higher for it: `'104kb'` for `'95kb'`, where `/posts` measures 102,606 B of the 106,496, and `'200kb'` for `'191kb'` in an app of `x new --shape offline`. A form you have and its budget stay as they are.
- `@ultimat3/cli`: `x g resource` writes three files fewer: the `ui.tsx`, its test and the card that no page used.
- `@ultimat3/cli`: `X_TYPECHECK_FAILED` says how many errors there are and quotes the first in the compiler's own words. It said "the project does not typecheck". For a `t()` key no catalog has, the fix is `x i18n check`, which names the catalog.
- `@ultimat3/http`: the `fix:` of a 404 sends you to `x routes` first, which names a page left in the wrong folder, and to `x g route` only if it names none. It offered to write a second page for an address that had one.

### Fixed

- `@ultimat3/cli`: the tests `x g resource`, `x g action` and `x g mutator` write stay green when you add the first `.enqueue()`: each installs a queue in memory. They failed with `X_DRIVER_UNAVAILABLE`.
- `@ultimat3/cli`: `x routes`, `x manifest` and `x doctor` name a page that lies outside `site/` and `app/`, with the command that moves it, as `x dev` does. They said nothing. It is a warning: none of them turns red.
- `@ultimat3/cli`: the fixes the shipped guards print for `X_UNZONED_DATE` and `X_UNDECLARED_ENV` compile as printed: `currentLocale()` with its import, and the relative import of `app.config`. Each left an undefined name. For a call that passes a locale or options the fix is the zone to add to them; it named a call to write over it, and a 24-hour clock was lost.
- `@ultimat3/ui`: `ErrorState` shows the `x` command of a fix as you can run it (`bunx x …`), like the terminal.
- `@ultimat3/cli`: the warning `x dev` prints about its development viewer no longer says "because this app has no sign-in page yet" in an app that has one. `x upgrade` changes that sentence in your `authenticator.ts`, unless you worded it yourself.
- `@ultimat3/cli`: `x i18n check` no longer lists keys as unused that a mounted admin or a framework component draws, and a new app has none left over.
- `@ultimat3/testing`'s README example for a live island delivers the rows and runs: it stopped before the answer, and its `root` was one folder short.
- `@ultimat3/cli`: the browser test `x g route` writes for a page on `app/` reads `pwa.offline.personalPages` from your `app.config.ts`. With `'last-member'` it expects the member's own copy offline; it expected the offline document, and was red on the right page.
