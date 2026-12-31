### Added

- `@ultimat3/render`: `noStore(data, { keepStored: true })`, for an `isr` page rendered while its data source is
  down. The good copy already stored stays and keeps being answered while later requests try again, where
  `noStore(data)` drops it. A visitor of a page nobody had stored gets the degraded one, uncached.
  [What `isr` never stores](https://github.com/developerz-ai/ultimate/wiki/Routes-And-Render-Modes#how-fast-a-purge-takes-a-page-down)
- `@ultimat3/render`: `defineRoute({ workerStrategy: 'cache-first' })` (or `'stale-while-revalidate'`) answers a
  page from the service worker's copy before the network, for an app shell that is the same for everybody.
  Undeclared, the network still comes first. Refused on a page rendered for one visitor.
  [The service worker's copy before the network](https://github.com/developerz-ai/ultimate/wiki/Routes-And-Render-Modes#workerstrategy--the-service-workers-copy-before-the-network)
- `@ultimat3/ui`: `<BarChart stacked keys series>` stacks any number of series in one bar per key (runs per hour by
  outcome). Two was the most it could stack. Gains stack up from zero and losses down from it, a gap adds nothing and the hidden table names it.
  [UI components](https://github.com/developerz-ai/ultimate/wiki/UI-Components)

### Fixed

- `@ultimat3/admin`: the audit screen reads the entries of the org it shows, by an index of its own. It walked the whole
  log, newest first, until a page was full: half a second at 500,000 entries for an org with few. The migrate step adds
  `x_admin_audit_org_idx`.
- `@ultimat3/admin`: the reason beside an amount that could not be read is said in the operator's language, and names
  the mark or the decimals that were wrong. It was the same English sentence in every locale.
- `@ultimat3/admin`: the summary over a refused form names each field by its label and links only to boxes the form
  draws. It showed column names, and a link to nowhere for a refusal over a column that is not on the form.
- `@ultimat3/seo`: `responsiveImage` writes a space in a file name as `%20` in `srcset`. A browser read the name up to the
  space, dropped every variant and loaded the full-size original.
- `@ultimat3/ui`: a live update no longer takes the focus out of a `Menu`, `Tabs`, a `Tree` or an `Accordion`. Their items
  were drawn anew each time the list came again, so the focus fell to the page, an open accordion section shut, and a
  lazy tree branch lost its reader the moment its children arrived. A `Menu` entry that turns into another kind of
  thing, a link that is disabled now, is still another element.
- `@ultimat3/ui`: `Tabs` and `Accordion` read an inline `items` list once per change. With three tabs, each panel was
  built eight times at mount and six more at every tab change, with whatever its effects do.
- `@ultimat3/ui`: a `NavList` in an island marks its current link. With icons in an inline `items` list none was marked.
- `@ultimat3/ui`: `DataTable` builds inline `columns` once per change, not twice for each row.
- `@ultimat3/ui`: in an island, a component handed to `footer`, `header`, `actions`, `icon`, `prefix` or another optional
  slot runs once. It ran twice, and the copy nobody saw kept its effects and listeners. This was so on `Card`, `Dialog`,
  `Drawer`, `Section`, `PageHeader`, `Toolbar`, `Form`, `Input`, `Alert`, `EmptyState`, `AppShell`, `BulkBar` and link `Tabs`.
- `@ultimat3/ui`: letters typed in a row on a `Tree` are one word, as in a `Menu`.
- `@ultimat3/ui`: link `Tabs` below the fold no longer scroll the page to themselves when their island mounts.
- `@ultimat3/ui`: a screen reader hears "No matches" and "Loading" in a `CommandPalette`. The first was in no live
  region, and the second arrived together with its region, which most screen readers do not read.
- `@ultimat3/render`: a stylesheet or a script that never answers no longer holds a soft navigation open for good, with
  every later `refresh()` waiting behind it. After 30 s the browser loads the page itself (a form's answer is reported,
  never sent again), and nothing that follows the missing script runs without it. An `async` script
  holds nothing up.
- `@ultimat3/render`: a page left while its scripts were still loading puts no more of them in the page that took its
  place, and no longer moves the focus there or tells `ultimate:navigated` a second time.
- `@ultimat3/render`: a streamed page keeps filling its holes when a link is followed while its scripts still load and
  the visitor stays on it (a `204`, a download, a modal). Its request was aborted, and the skeletons stood for good.
- `@ultimat3/ui`: a `BarChart` of values near the largest number there is draws them. The sum was `Infinity`, and every
  bar had no place.

### Security

- `@ultimat3/render`: a value in a style object is one declaration. `style={{ color: row.colour }}` over a row holding
  `red;position:fixed;inset:0` wrote all three on the server, where a browser sets none; such a value is now left out.
  A `;` inside a string, a comment, a bracket or a `url(data:…)` still belongs to the value, and so does an escaped
  mark (`var(--spacing-2\.5)`). Left out as well: an escape of a letter or a digit outside a string (`\31 23`), for it
  can spell `url`, and a `{ … }` block, but in a custom property (`--theme: { color: red; }`), where it is a value.
