# UI components

`@ultimat3/ui` — SolidJS components on the semantic tokens in [Theming](Theming). SCSS modules, logical properties, no Tailwind, no CSS-in-JS.

`As of 2026-09`. Stable API — semver from here ([Upgrading](Upgrading)).

## The catalog is generated — read it, don't ask

**[`packages/ui/CATALOG.md`](https://github.com/developerz-ai/ultimate/blob/main/packages/ui/CATALOG.md)** documents every component with every prop, every type, and the token scales, parsed straight out of `packages/ui/src/components/*.tsx`. It ships inside the npm tarball, so it is on disk at `node_modules/@ultimat3/ui/CATALOG.md` in any app.

**How many there are is a question for the file, never for this page.** It carried `52` for two majors:

```bash
head -7 node_modules/@ultimat3/ui/CATALOG.md   # the count and every name, on one line
```

| Concern | Answer |
|---|---|
| Regenerate | `bun run --filter @ultimat3/ui catalog` |
| Drift | `catalog.test.ts` compares the committed file byte-for-byte against a fresh build; a prop change with no regen is a red `x verify` |
| Hand edits | refused by the same test — the file carries a `GENERATED` banner |

Backgrounds, interaction and text effects (`Aurora`, `SpotlightCard`, `CountUp`, `ShaderBackground`, …) are the optional [`@ultimat3/effects`](Effects) package, not part of this one.

This page does **not** restate the catalog. It covers the four page composites, because they are the ones an agent picks wrong.

**Which component to reach for is not the same question as how it must behave.** The four-state
decision, skeleton-versus-spinner, response tiers, optimistic writes, forms, motion, focus, toasts
and images are [Interface rules](Interface-Rules) — one page, every rule marked either with the
guard, type or gate step that refuses it, or as judgement nothing checks.

**Form errors are translated on `FormIssue.rule`.** `formBinding`'s `messageFor` receives the same
`rule` and `params` (`string.min`, `{ min: 3 }`) from the local parse and from the server's
`X_INPUT_INVALID`, whose problem document carries the structured `issues` list —
``messageFor: (issue) => t(`form.${issue.rule}`, issue.params)``. See [I18n](I18n).

## The four page composites

A screen that hand-rolls a header grid is the bug these exist to prevent. All four hold no state — the route owns it.

### `AppShell`

The frame: skip link, landmarks, optional sidebar. Off-canvas navigation is `Drawer`, not a prop here.

| Prop | Type | Default |
|---|---|---|
| `children` | `JSX.Element` | required |
| `header` | `JSX.Element` | omitted → no `<header>` |
| `sidebar` | `JSX.Element` | omitted → no `<nav>`, and the grid collapses to one column |
| `footer` | `JSX.Element` | omitted → no `<footer>` |
| `bottomNav` | `JSX.Element` — a `<BottomNav>` | omitted → none; given, shown below `md` only, last, sticky to the bottom edge and in flow, so it reserves its own height. `BulkBar` and `Toaster` rest on top of it; a bar of your own does with `inset-block-end: var(--shell-bottom, 0px)`. Focus and fragments stop clear of all of them; say how high yours is with `--edge-selection` on `html` |
| `sidebarLabel` | `string` | `t('ui.navigation')` |
| `skipLabel` | `string` | `t('ui.skip')` |
| `sidebarWidth` | `string` | `'16rem'` |
| `stickyHeader` | `boolean` | **sticky unless explicitly `false`** — `undefined` is sticky |
| `class` | `string` | — |

Landmark order in the DOM: `banner` → `navigation` → `main` → `contentinfo` → the bottom bar's `navigation`. `<main>` is unconditional.

The sidebar's content is `NavList` and the bottom bar's is `BottomNav` (five links at most); both mark the current page by one rule, `currentOf(items, href)` — the longest covering href wins, so `/runs/7` marks `/runs`. The bar's padding clears the home indicator through `t.safe-area-padding(block-end)` (`viewport-fit=cover` on the page).

The skip link is real, not decorative: `<main>` carries `tabindex={-1}` so focus actually moves there, and the link's `href` and the target's `id` are derived from one `shellIds()` call, so they cannot drift apart. It sits off-screen at `translate: 0 -400%` and slides in on `:focus-visible`.

### `PageHeader`

| Prop | Type | Default |
|---|---|---|
| `title` | `string` | required |
| `description` | `string` | omitted |
| `actions` | `JSX.Element` | omitted |
| `breadcrumbs` | `readonly BreadcrumbItem[]` | omitted → no `Breadcrumb` |
| `level` | `1 \| 2 \| 3 \| 4 \| 5 \| 6` | **`1`** |
| `media` | `JSX.Element` | omitted |
| `class` | `string` | — |

### `Section`

| Prop | Type | Default |
|---|---|---|
| `children` | `JSX.Element` | required |
| `title` | `string` | omitted → an unlabelled grouping, no `aria-labelledby` |
| `description` | `string` | omitted |
| `actions` | `JSX.Element` | omitted |
| `level` | `1` … `6` | **`2`** |
| `as` | `'section' \| 'article' \| 'aside'` | **`'section'`** |
| `class` | `string` | — |

A `title` wires `aria-labelledby` to the heading's generated id automatically. The head block disappears entirely when both `title` and `actions` are absent, so an untitled `Section` costs no markup.

A `level` outside 1–6 throws `X_UI_INVALID_VALUE` rather than emitting an `<h7>`.

### `Toolbar`

| Prop | Type | Default |
|---|---|---|
| `children` | `JSX.Element` | required |
| `actions` | `JSX.Element` | omitted → no trailing group |
| `label` | `string` | **required** |
| `surface` | `boolean` | falsey |
| `class` | `string` | — |

`label` is required because `role="toolbar"` with no accessible name is an unnamed group. Arrow keys move through the focusable children via a roving tabindex, horizontal, direction-aware, **not** looping.

## A control that navigates is a `Link`

`Button` has no `href`. A link that looks like a button is `<Link appearance="button">`; a pager on a server-rendered list is `<Pagination hrefFor>`. Neither needs an island.

```tsx
import type { Page } from '@ultimat3/core';
import { t } from '@ultimat3/i18n';
import { Link, listUrl, Pagination } from '@ultimat3/ui';

export function PostsFooter(props: { readonly url: URL; readonly page: Page<object> }) {
  // `page` is a framework `Page` (a query's `.page()`): `nextCursor` is `string | null`, handed as is.
  const list = listUrl(props.url, { sorts: ['title', 'createdAt'] });
  return (
    <>
      <Link appearance="button" variant="secondary" size="sm" href="/posts/new">{t('posts.new')}</Link>
      <Pagination nextCursor={props.page.nextCursor} hrefFor={list.hrefFor} firstHref={list.firstHref} />
    </>
  );
}
```

`listUrl(url, { sorts, ns?, limit? })` reads a list's state out of its URL — `sort`, `cursor`, `limit`, `q`, never throwing: an unknown sort or a hostile limit is the default — and writes it back as hrefs: `hrefFor` (the cursor, everything else kept), `sortHrefFor` and `href(change)` (the change, the cursor dropped), `firstHref` (`undefined` on the first page). Param names are `sort`, `dir`, `after`, `limit`, `q`; `ns: 'runs'` prefixes them all (`runs.after`) for two lists on a page, and then any change but a cursor drops every cursor on the page, since a cursor is bound to its filter and sort (`X_CURSOR_INVALID`). The same object feeds a `DataTable`'s `hrefFor`, `sortHrefFor` and `firstHref`.

| Component | Mode | Props | Renders |
|---|---|---|---|
| `Link` | text (default) | `underline`, `tone: 'accent' \| 'inherit'` | `<a>` with the link classes |
| `Link` | `appearance="button"` | `variant`, `tone` (any `Tone`), `size`, `fullWidth`, `iconStart`, `iconEnd` | `<a>` with `Button`'s classes — one set of button styles, two elements |
| `Pagination` | callbacks | `onCursor`, or `page` + `totalPages` + `onPage`; `onFirst` | `<button>`s; needs an island |
| `Pagination` | links | `hrefFor(cursor, direction)`; `firstHref` | `<a rel="prev">` / `<a rel="next">`; Next with no cursor is a disabled button |
| `DataTable` | callbacks / links | `onCursor` + `onFirst`, or `hrefFor(cursor, direction)` + `firstHref` | its pager, in that mode — the props are handed straight to `Pagination` |

A cursor that is `null` or absent is one state: no page that way. Previous is drawn only when a `prevCursor` is given or the pager is numbered — a keyset `Page` has no way back, so its pager draws Next and, given `firstHref` / `onFirst`, First. Next holds the trailing edge either way.

One mode per use, and the type holds it: `hrefFor` beside `onCursor`, `onPage`, `page` or `totalPages` does not compile, and neither does `underline` on a button-link or `variant` on a text link. Link mode pages by cursor only. `Link` also takes `rel?: 'next' | 'prev'`, which joins the `noopener noreferrer` an external link always carries.

## Rules an agent must not break

- **SCSS modules only.** `Foo.tsx` + `Foo.module.scss`, always paired. The only inline `style` allowed is a CSS custom property.
- **Logical properties.** `margin-inline`, `inset-inline-start`, `text-align: start`. A `left`/`right` in a stylesheet is a bug.
- **No hardcoded strings.** Label props, or the built-in keys in `src/i18n-keys.ts` → [I18n](I18n).
- **No raw colours.** `t.role('<role>')` or `var(--color-*)` → [Theming](Theming).
- **No prop spreading.** Components declare explicit props; there is no `{...rest}`.
- **`solid-js` is a type-only import** inside the package — reactive access goes through one registered adapter, so the design system does not pin a renderer version.
- Formatting logic lives in a pure `*-view.ts` beside the component (`money-view.ts`, `date-time-view.ts`), testable with no renderer.
- **What a person entered stays until its prop changes.** In an island `value` and `checked` are written when THEY change, never because an error, a label or `disabled` beside them did (`As of 2026-12`). The same rule with a prop and without one: a prop that goes away empties the control, one that arrives fills it, but a box whose `checked` was `false` keeps a tick made over it when the prop goes, and the value a control was first drawn with is what a form reset gives back; the boxes of a `DataTable` or `Board` whose selection has `onChange` get what is selected now. Refusing an edit is the caller's write: `event.currentTarget.value = before` in the handler. `Field` hands its render prop ONE live object: spread it (`{(control) => <Input {...control} />}`) or read it inside the control's attributes. Destructured in the parameter list it is read too early, and each new error draws an empty control.
- **A key never loses its reader.** Another month in a `Calendar`, a sort, a page, a removed chip: focus stays on the control that was pressed, or goes to the next one that can take it when that one left or was disabled. Nor does a live update (`As of 33.5`): an item of a `Menu`, `Tabs`, `Tree` or `Accordion` keeps its element for as long as its `id` is listed, so a label that counts or children that arrive leave the focus, and the section a reader opened, where they are. A `Menu` entry that becomes another kind of thing (a link that is disabled now, or that posts) is another element, and the focus it had goes with the old one.
- **Choosing from a list is three controls, never one with modes.** `Select` (short, closed), `SearchableSelect` (long, closed, value ≠ label — no-script it is the native `<select>`), `Combobox` (free text). There is no `<Select searchable>`: every `Select` island would carry the listbox.
- **A destructive question is `ConfirmDialog`, never `confirm(`.** Cancel is focused, the backdrop never dismisses, `action` posts with scripting off, `onConfirm` stays open on a refusal; `formId` names the inner `<form>` so ticked rows outside the dialog post with the confirm (`<input form="…">`), and `reload`, with `action`, puts `data-x-reload` on it (a full document load after the post; with `onConfirm` nothing submits, so it is refused by the type); the confirm label is a verb with no default. `guards/native-confirm.ts` refuses `confirm(` in app code.
- **Shortcuts are one table per island, merged per page.** `useHotkeys([{ keys, label, run }])`; `ShortcutSheet` lists the merged table on `?` and `useCommandPalette` adds `mod+k` to it — so the legend cannot drift from the bindings. The framework reserves no key. `modalOpen(document)` suppresses rows while a document-visible `showModal()` dialog or open `aria-modal` dialog is present. For a key from an open shadow root, its composed path also detects a `showModal()` dialog, but not a nonmodal `show()` dialog marked `aria-modal` in browsers supporting `:modal`. A closed shadow root hides its dialogs from both checks. Components with either kind of undetected dialog must stop their own keys (`event.stopPropagation()` in the dialog), so `?` opens no second sheet and `mod+k` reaches no page behind a confirmation; Escape stays the dialog's. `ShortcutSheet` is withheld only where the primary pointer is coarse with no hover, `(hover: none) and (pointer: coarse)`: a phone or tablet, a heuristic a tablet with a keyboard also matches. `As of 2026-11-29`.
- **A panel under a button is `NativePopover` or `Popover`, by who holds the open state.** `NativePopover` is the platform `popover`: the button's `popovertarget` opens it, the browser closes it on Esc and a press outside, and it costs a page 0 B and no island (an org switcher, an account menu in the header every page carries). Opening it moves focus into the panel; a long panel scrolls inside the viewport. Anchored under its button where the engine has `position-area`, centred in the top layer where it has popovers but no anchoring, and in flow, always open, where it has no popovers. `Popover` is controlled (`open`, `onOpenChange`) and needs an island: use it when the panel's content is client state. `As of 2026-11-29`.
- **The bottom sheet is `Drawer side="block-end" grabber`.** There is no `Sheet`. Link tabs are `Tabs` with `hrefFor` — a `<nav>`, never `role="tab"`.
- **Charts: options on the shipped charts, not new charts.** Signed bars and sparklines, `null` gaps, `at` for true x, `references`, `stacked` areas and bars (`<BarChart stacked keys series>`: runs per hour by outcome, one bar per key, losses in a stack below zero; a gap adds nothing and the table names it), `tone` per series, `Gauge` `thresholds`/`target`, `Meter` `target`. The two new names are `HeatStrip` and `LiveIndicator`, which no chart's shape covers. A stat grid is `Grid minColumn`.
- **Which list, when.** Records with columns: `DataTable`. Thousands of one-shape rows: `VirtualList` (no script, every row renders; with script, under 100 mounted). Things inside things: `Tree` — `hrefFor` is `<details>` and links at 0 B, `onSelect` is the island's `role="tree"`. What happened: `Timeline` (+ `InfiniteScroll` + `RelativeTime` is the activity feed; there is no feed component). Facts about one thing: `DescriptionList`, never a two-column `Table`.
- **Dates are the native input first.** `DatePicker`/`DateRangePicker` are `<input type="date">` with a `Calendar` popover only on a fine pointer with script. A date is a `PlainDate`; a window (`TimeRangePicker`, `timeRangeUrl`) is instants and takes a REQUIRED `timeZone`. Presets are the app's. `Slider` is `<input type="range">`; a segmented control is `Radio appearance="segmented"`; there is no number stepper.
- **Reordering is `SortableList` and `Board`, a split is `SplitPane`** — one Pointer Events gesture, never HTML5 drag. A drop calls `onMove` once and is a request: the row holds until it settles, a rejection restores it and says so. `canDrop(item, group)` is the one seam for a WIP limit or a status machine. With `action`, each row is a real `<form>` (Up/Down, or a target `select` per card). The handle alone has `touch-action: none`, so a phone still scrolls from a row's body. `SplitPane` is one column below `md`; `onResize` + `value` is how a split persists — storage is the app's.
- **Selecting rows is `selection` on `DataTable` and `Board`, one shape for both** (`As of 2026-11`). `selection: { name, form?, value, onChange?, label, selectable?, matching?, actions? }`. Scripting off, every row is a native checkbox posting its key under `name` in one `form`, and the caller's `actions` in the `BulkBar` submit it. With `onChange`: Shift+click ranges from the last row clicked; on a row's box Down/Up move, Shift+Down/Up extend, Ctrl/Cmd+A ticks the page, Escape clears (the ARIA grid pattern; Space stays the checkbox's); a table adds a tick-all header box; a finger held on a board card ticks it (a table row's long press is its own callback, `onRowLongPress`, below). `value` is a `RowSelection`: `{ kind: 'keys', keys }` or `{ kind: 'matching', filter }`. **"All matching" carries the filter, never ids** — its box posts `matching.filter` under `matching.name`, and a server that receives it re-runs the filter and ignores the keys beside it. A key that left `rows`, or a `matching` from another filter, is pruned through `onChange` (never while a first page loads), and with `onChange` the bar's status region counts the ticked rows still on the list — or, under "all matching", the filter's whole `matching.count`; scripting off it shows no count, which could not follow the boxes. `matching.name` must differ from `name` (`X_UI_INVALID_VALUE`). `selectable(item)` answering false leaves a row with an empty selection cell: it is out of the tick-all box, Ctrl/Cmd+A, the Shift range and the count, and posts nothing; a selected key that stops being selectable is pruned like one that left the list. Absent, every row is selectable. It judges explicit keys only: "all matching" posts its filter and shows `matching.count` as given, so the caller restricts both to the rows the reader may act on. A `Board` with `action` already draws a `<form>` per card, so its bulk form stands apart from the board, named by `form`, with its submit buttons carrying the same `form`. The bar is `BulkBar`, usable alone.
- **A long press is `bindLongPress(el, fire)`, one binder for every surface** (`As of 2026-11`). A touch held still for `LONG_PRESS_MS` (500 ms) fires once; a short tap, travel past the drag threshold, a mouse or a pen never do. Only the lift's own click is swallowed — a keyboard activation (`detail` 0) and every later click are the reader's — and the held finger's context menu is cancelled. It answers the function that cancels a press still held: call it when the element goes (`onCleanup`). A `Board` card in callback mode ticks its box with it; a `DataTable` in callback mode takes `onRowLongPress(row)`, called with the row as it is when the press fires, set for the table's life (link mode refuses the prop: a page that never hydrates binds nothing). `longPress(fire, timer, ms?)` is the pure state machine under the binder, over an injected timer, for a gesture of an app's own.
- **What a model wrote is `Markdown`; code is `CodeBlock`; never `innerHTML`.** Raw HTML prints as text, links only http/https/mailto/relative, a remote image prints its alt as a link unless `resolveImage` vouches for it, `baseLevel` defaults to 2. Fences go through `CodeBlock`, highlighted only by the `languages` the caller passes (`allLanguages` on a server page; one named language in an island). Structured payloads are `JsonView`, changes `DiffView` (two texts or a unified patch), structured logs `LogViewer`, terminal output `TerminalView` (SGR colours as roles). A rich-text editor is `Textarea` plus a `Markdown` preview.

## Error codes

| Code | Means |
|---|---|
| `X_TOKEN_UNKNOWN` | a design token role that does not exist; `cause` lists the ones that do |
| `X_THEME_INVALID` | a theme that is not `light` or `dark` |
| `X_UI_RUNTIME_MISSING` | a host capability the component needs is absent (`IntersectionObserver`, `localStorage`) |
| `X_UI_INVALID_VALUE` | a formatting component got an unrenderable value — `NaN` money, an invalid date, a heading level off the scale |

Full rows: [Error codes](Error-Codes).
