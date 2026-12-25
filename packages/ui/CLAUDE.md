# @ultimat3/ui — agent notes

Tier 4. Imports `@ultimat3/core`, `schema`, `i18n`, `money`, `time` (each in `package.json` and `tsconfig.json` references). `src/form/` takes `StandardSchemaV1`/`StandardResult`, `formatPath` and `issueRuleFacts` from `@ultimat3/schema`, never a copy. Never `http`, `action`, `render`, `admin` — `render` is tier 4 too, which keeps the static bundle graph out of the design system.

## Boundary

| Owns | Does not own |
|---|---|
| design tokens, theme resolution, Solid primitives, a11y helpers, the Lucide icon wrapper | routing, data fetching, business logic, layout of a specific app, icon **artwork** |

## Hard rules

- **SCSS modules only.** `Foo.tsx` + `Foo.module.scss`, always paired. No Tailwind, no CSS-in-JS, no inline `style` except CSS custom properties.
- **No raw colours.** Only `t.role('<role>')` / `var(--color-*)`. Canonical roles live in `src/tokens/_colors.scss`; `tokens.ts` mirrors them and `tokens.test.ts` fails on drift.
- **No raw length, breakpoint, z-index, shadow or duration** in any sheet here: `t.space()` / `t.stroke()` / `t.rem()`, `respond-*`, `t.z()`, `t.shadow()`, `t.duration()`. Held by `packages/cli/src/templates/scaffold-guards-style.test.ts`, which runs the guards `x new` ships over this package.
- **Logical properties only.** `margin-inline`, `inset-inline-start`, `text-align: start`. A `left`/`right` in a stylesheet is a bug.
- **solid-js is a type-only import.** All reactive access goes through `src/theme/solid-adapter.ts`; never `import { createSignal } from 'solid-js'`. The runtime uses Solid 2's own signatures; a keyed row's root is made under the body's owner; a handler never reads back its own write. Full rule: `docs/history/ui.md#the-solid-2-runtime-seam`
- **Motion is `@ultimat3/ui/motion`, on WAAPI, and nothing else** (`src/motion/`; every engine ours, no runtime dependency, `wiki/Motion.md`). Timing is the token scale read RESOLVED (`motionTiming`, so `defineTheme({ motion })` applies); every module asks `motionAllowed()` — `prefers-reduced-motion` OR `html[data-motion="paused"]` (`MotionToggle`, WCAG 2.2.2; the CSS half is `_motion.scss`'s `guards`) — and a stilled animation runs `STILL_MS`, never 0. Spring rungs are `springLinear()` output COMMITTED in `tokens.ts` and `$spring`, emitted as `--easing-<name>`: `spring-linear.test.ts` regenerates both. One IntersectionObserver module (`in-view.ts`), one frame loop (`frameLoop`: reduced, paused, hidden, offscreen — a set, never a boolean). `Presence`/`PresenceList` own their wrapper element (no child resolution), rules in `presence-view.ts`/`presence-list-view.ts`; an exit is HELD until it finishes, a reversal plays back from where it is.
- **The runtime SLOT is `src/theme/runtime-slot.ts`; the RULE is `solid-adapter.ts`, and the split is a byte measurement.** `solid-adapter.ts` reaches `../errors` and so core's error registry; the slot imports nothing, so an island that only calls `setSolidRuntime` pays 72 B, not 5,713 (measured 2026-08-23). `scripts/ui-barrel-bytes.test.ts` holds the ceiling at 1 kB.
- **The barrel is the ONE import path; component subpath exports are refused on measurement** (issue #275): a barrel import and a deep path emit the same modules and bytes. The two JavaScript subpaths are measured exceptions: `./icons/*` (1,767 data modules no bundler can split) and `./motion` (a barrel-only island carries ZERO motion modules; `MotionToggle`, on the barrel, carries `motion-gate.ts` alone). Pinned by `scripts/ui-motion-bytes.test.ts` and `ui-barrel-bytes.test.ts`, which also compares barrel and deep path module for module. Full rule: `docs/history/ui.md#moved-out-for-plan-101s-motion-slice`
- **`useUi()`'s server branch is a SLOT, and the module that fills it is browser-mapped** (issue #490). `context.ts` imports no value from `@ultimat3/i18n` or `@ultimat3/time`. `src/theme/ambient.ts` registers into `ambient-slot.ts` at import; `index.ts` imports it BARE above every re-export; `package.json`'s `browser` field maps it to `ambient.browser.ts`. A test reaching components by module path must `import './ambient'` itself. `errors.ts` is pure: `registerErrorCodes()` is `src/error-registry.ts`, imported bare.
- **`solid()` always answers off-DOM.** No runtime and no DOM is a server render (`INERT_SOLID_RUNTIME`, `src/theme/inert-runtime.ts`); a DOM with no runtime is still `X_UI_RUNTIME_MISSING`. Full rule: `docs/history/ui.md`
- **`useUi()` reads the request on the server**, via `ambientUiContext()` — `currentLocale()`, `currentTimeZone()`, `useI18n()`, which read **core's own `Ctx.locale` / `Ctx.tz`** (written once per request by `@ultimat3/http`'s `locale` stage). Never add a second ambient store here or in `i18n`/`time`. `theme`/`currency` have no ambient source at all.
- **Every locale-sensitive call takes the locale as an ARGUMENT, `toLocaleUpperCase` included.** `initialsOf(name, locale)` reads `useUi().locale`; a bare `toLocaleUpperCase()` reads the runtime's default (Turkish dotted `i` → `İ`).
- **`UiProvider` is client-only and throws on the server** (`providerNeedsRuntimeError`, the same `X_UI_RUNTIME_MISSING`): in an inert tree it reaches no descendant. Full rule: `docs/history/ui.md`
- **A component may call `solid()` freely.** Its effects must stay DOM-only work — they simply never run on the server.
- **No `{...rest}` prop spreading.** Splitting props reactively needs solid's `splitProps` (a value import), so components declare explicit props and read `props.x` inside JSX.
- **One mode per use is a UNION of interfaces** (`LinkProps`, `PaginationProps`, `DataTableProps` — where the mode covers the pager AND the sort headers: `hrefFor` + `sortHrefFor`, or `onCursor` + `onSortChange`; a linked table never renders a button with no handler): a mode forbids the other's props with `x?: undefined`, and `catalog/parse-component.ts` merges the modes.
- **No hardcoded strings.** Label props, or `useUi().t(UI_KEYS.x)`. New built-in strings go in `src/ui-keys.ts`, one `export const` each: `UI_KEYS` is its namespace, so an island keeps only the keys it reads (`i18n-keys-shake.test.ts`).
- **Page layout is four composites**: `AppShell` (frame + skip link + landmarks), `PageHeader`, `Section`, `Toolbar`. A screen that hand-rolls a header grid is the bug they exist to prevent. `AppShell` holds no state; its mobile nav is a no-JS `popover`, and `Drawer` stays the modal off-canvas.
- **Restyling goes through `defineTheme()`**, never a forked stylesheet and never an SCSS `with ()` override. Its values are validated, not escaped: the output lands in a `<style>` element.
- **Links, nav and focus read their alias roles** (`link`, `link-strong`, `nav-active`, `focus`), never `accent`: unset they fall back to it (`COLOR_ALIASES`), so a brand can split them off.
- **`@include t.tone-classes`** emits the `.tone-*` custom-property blocks. Never hand-write a seventh copy; `$tones` in `_colors.scss` mirrors `TONES` and `variants.test.ts` gates it.
- **Icons are generated, never authored.** `src/icons/glyphs/*.ts` is one module per Lucide icon, written by `bun run icons` from `lucide-static@LUCIDE_VERSION`. Never hand-edit a glyph, never add a hand-drawn one, never introduce a second icon source. An upstream fix is a version bump plus a re-run. `lucide` itself is NOT a dependency — the data is committed, so the package still installs, typechecks and renders offline with zero runtime deps.
- **One icon, one module.** The `Icon` component takes a `glyph`, not a name: a `name → glyph` map would be one module holding 1767 icons, and no bundler can split that. Per-icon imports are the whole point (As of 2026-12, `Bun.build` minified, the first glyphs alphabetically: 1 = 150 B, 50 = 8.9 kB).
- **Server-rendered first, an island second.** Correct server-rendered and usable with scripting off; listeners and observers are additive; in an island the body runs ONCE, so branches live inside the returned JSX; ids carry a per-copy scope (`a11y.ts`). Full rule: `docs/history/ui.md`
- **`inert-render.test.ts` must not assume which factory its `.tsx` compiled to**: the walker recognises both `h`s, and the first test asserts a recognised node. Full rule: `docs/history/ui.md`
- **Components are not unit-tested through a renderer.** `.tsx` compiles to `@ultimat3/render`'s `h`, which this package may not import, so every rule lives in a pure module beside the component (`icon-glyph.ts`, `accordion-view.ts`, `combobox-filter.ts`, `infinite-scroll-view.ts`) and *that* is what the tests assert.
- Formatting logic lives in a pure `*-view.ts` next to the component (`money-view.ts`, `date-time-view.ts`) so it is testable with no renderer. Every other renderer-free core follows the same rule under its own name (`sort-state.ts`, `image-source.ts`) — the `.tsx` holds markup, never a rule.
- **The rule being pure is not enough — the WIRING is tested too.** `@ultimat3/core/render-nodes` reads the props an element carries (`renderNodes`, `fire`, `attachRef`) and `src/fake-dom-fixture.ts` is a DOM where a disabled control refuses focus; TEST-ONLY, never in `index.ts`. A keyboard or form-participation claim is proven in `components/interaction.test.ts`.
- **A roving group excludes disabled items from both answers** — the set arrows walk and the one item holding the tab stop (`src/roving.ts`). `focus()` on a disabled control is a no-op, so a disabled item left in the list pins the reducer on its index forever. And a control that answers arrows itself (`handlesOwnArrowKeys`) keeps them: a `Toolbar` exists to hold a search field.
- **A single-winner state attribute is decided by POSITION, never by a missing prop.** `Breadcrumb` gives `aria-current="page"` to the last item and to nothing else; an href-less ancestor renders as plain text with no `aria-current` at all. Reading "no href" as "is the current page" put two of them in one `<nav>`. `Tabs.tsx` is the same rule for `tabindex`, and `Breadcrumb.test.ts` proves it through `renderNodes` (`@ultimat3/core/render-nodes`) rather than through the pure helper.
- **One async region, four branches, and `empty` is unreachable while `pending`.** `asyncBranch` (`src/components/async-branch.ts`) is the ONLY place the decision is made — `AsyncRegion` renders it, `DataTable` calls it. `AsyncState` is core's (imported, never re-exported). `empty` and `ready` are REQUIRED props; `refreshing` carries the previous data and dims it (`aria-busy`), never tears it down; `reserve` feeds the placeholder AND every branch's `min-block-size`.
- **A toast dwell stops for THREE independent reasons** — hover, focus-within, `document.hidden` — so `ToastHold` is a set, never a boolean. Duration is a TOKEN (`TOAST_DWELL_MS`). Rules are pure (`src/toast/toast-state.ts`), the clock injected (`ToastEnv`); a server render gets `INERT_TOAST_ENV` and `ToastRegion` still emits its empty live region.
- **`announce()` writes into a region `AppShell` already rendered** (`liveRegionAttrs` is the one derivation). For a state change with no surface of its own; a notification is a `Toast` — never both for one message.
- **`loading` never sets the native `disabled` attribute** (`Button`): `aria-disabled` + a refused click keeps it focusable and readable; `Button.module.scss` restores full opacity under `[aria-busy='true']`. `<Form busy>` refuses the submit again.
- **A failed submit focuses the first invalid CONTROL, and the summary only when there is none.** `firstInvalidField` answers in DECLARATION order; `fieldSelector` is the allowlist between a caller's string and a selector. Once per failure: only a CHANGED `(invalidField, error)` moves focus (`Form.test.ts`, real Solid).
- **`defineTheme()` refuses a palette that fails WCAG 2.2 AA** (`X_UI_CONTRAST_INSUFFICIENT`), measured against `CONTRAST_PAIRS` on the RESOLVED palette, only for pairings the brand changed. AA, never APCA.
- **Commands and navigation** (`ConfirmDialog`, `useHotkeys`, `ShortcutSheet`, `useCommandPalette`, `NavList`, `BottomNav`, `PullToRefresh`, the `Drawer` sheet): one hotkey listener and one merged table per page, one current link by `currentOf`. Full rule: `docs/history/ui.md#commands-and-navigation`
- **A preset is a BASE, never a mode.** `defineTheme({ preset })` merges `THEME_PRESETS[name]` under the app's overrides key by key (an `undefined` override is no override), then runs every existing check on the merged result. A preset states ALL colour roles in both themes, so `presets.test.ts` measures it alone against `CONTRAST_PAIRS`, the chart CVD floor and the scrim rule. A new preset is a row in `presets.ts` plus its file; no preset forces a theme or ships CSS.
- **Chart series are measured twice**: 3:1 on all four surfaces (`CONTRAST_PAIRS`) and `CHART_DISTINCT_MIN` ΔE apart under CVD simulation (`colour-vision.ts`). Full rule: `docs/history/ui.md#moved-out-for-plan-101s-motion-slice`
- **A `defineTheme()` shadow is a GRAMMAR match** (`theme/shadow-value.ts`), not a pattern of allowed characters: layers of lengths plus `rgb(R G B / a)` or `rgb(var(--color-<known role>) / a)`. The glow and tinted rungs read `--color-accent`, so a brand's accent recolours them for free — `tokens.test.ts` refuses a channel literal there.
- **Live semantics belong to the container that outlives the message**: `ToastRegion`'s `<ol>` carries `aria-live`; a `Toast` is a plain `<li>`. Full rule: `docs/history/ui.md#moved-out-for-plan-101s-motion-slice`
- **`aria-checked` never mirrors a native `checked`**: `Checkbox` writes only `'mixed'`, `Switch` none (over a `biome-ignore` saying why). Full rule: `docs/history/ui.md#moved-out-for-plan-101s-motion-slice`
- **A form binds to an action; it never decides for one.** `useForm` (`src/form/`) is a binding, never a primitive or a component: `submit` is REQUIRED and the only producer of `succeeded`; the client parse's value is discarded, only its issues read. Full rule: `docs/history/ui.md`
- **One path grammar, both directions**: a control's `name` IS the issue's path (`items[0].price`); `parseFieldPath` inverts `@ultimat3/schema`'s `formatPath`, refusing `__proto__`, `items[]`, `items.0.price` and an index above `MAX_FIELD_INDEX`. Full rule: `docs/history/ui.md#moved-out-for-plan-101s-motion-slice`
- **An issue that matches no declared field is SURFACED, never swallowed** — to `formErrors`, near misses included; two issues on one field both survive. Full rule: `docs/history/ui.md#moved-out-for-plan-101s-motion-slice`
- **The framework ships the mapping and no copy table.** `FormIssue.message` is never user-facing; `messageFor` is required and the app's, keyed on `FormIssue.rule` + `params`; no `ui.form.*` key. Full rule: `docs/history/ui.md`
- **`issuesFromRejection` parses the cause line** (no issue list on the wire): `docs/history/ui.md`.
- **`VirtualList` pins the row at its box's edge by DOM position, re-pins on every move of its drawn range, and bounds itself under a cap** (`ui-virtual-list.e2e.test.ts`). Full rule: `docs/history/ui.md#moved-out-for-plan-101s-motion-slice`
- **A picker's native input is the value**; its calendar mounts from an effect on `(pointer: fine)`. A window's `timeZone` is required. `NativePopover` is the scriptless one (platform `popover`), `Popover` the controlled one. A `Popover` or `Menu` trigger is built once (getters): a rebuilt one is the node the trap hands focus back to (`ui-a11y-roles.e2e.test.ts`).
- **A drop is a request, and one effect places the rows** (`drag/sort-controller.ts`, `sort-surface.tsx`): `onMove` decides, the preview holds until it settles, a rejection restores. Rows move between lists through `placeRows` in ONE effect — Solid's per-list reconcile `remove()`d a card the destination had just taken (`ui-drag.e2e.test.ts`).
- **Viewers never write HTML** (`viewers-no-html.test.ts`): text → tree → elements; links only http/https/mailto/relative; languages are passed, never imported by a viewer (`ui-barrel-bytes.test.ts`).
- **Generated icon source is a CODE sink, and the icon NAME is a third sink with no escape**: attribute values through `JSON.stringify` + `SAFE_ATTR_VALUE`, names through `SAFE_ICON_NAME` before `out.set`; malformed upstream data is `X_UI_INVALID_VALUE`. Full rule: `docs/history/ui.md#moved-out-for-plan-101s-motion-slice`

## Files

| Path | Responsibility |
|---|---|
| `src/tokens/*.scss` | canonical token maps + `_mixins.scss` authoring helpers (`respond-to`/`-down`/`-between`) + `_units.scss` (`rem()`, `fluid()`). Every `@error` is `string.unquote('X_CODE: … fix: …')` with a REGISTERED code — `mixins.test.ts` |
| `src/tokens/theme.scss` | the only stylesheet that emits global custom properties |
| `src/motion/` | `@ultimat3/ui/motion`: `motion-gate.ts` (may it move), `motion-timing.ts`, `animate.ts` (typed frames → WAAPI), `stagger.ts`, `in-view.ts`, `scroll-linked.ts` (scroll timelines), `layout.ts` (FLIP), `frame-loop.ts`, `spring-linear.ts`, `Presence.tsx` · `PresenceList.tsx` over their pure views |
| `src/list-url.ts` | a list's URL state read leniently, written as hrefs; `ui-barrel-bytes.test.ts` refuses it in a component-only island |
| `src/components/data-table-rows.ts` | keyed rows: one `createRoot` per `rowKey`; a duplicate is `X_UI_INVALID_VALUE`; a row whose build throws is disposed, never cached. Full rule: `docs/history/ui.md` |
| `src/tokens/reset.scss` | the reset, ZERO specificity: every rule a component may restyle sits in `:where(…)` whole, pseudo-class inside (`:where(a:hover)`, never `:where(a):hover`). `a:hover` (0,1,1) beat `.primary` and hid a button link's text until 22.3.2. `reset.test.ts` computes it |
| `src/theme/runtime-slot.ts` | the module-scope slot holding the app's Solid runtime — and nothing else, so registering one costs an island 72 B |
| `src/theme/solid-adapter.ts` | the runtime's SHAPE, and the one rule that decides which runtime a render gets |
| `src/theme/inert-runtime.ts` | `INERT_SOLID_RUNTIME` — what a server render IS, not a stub of what it lacks |
| `src/theme/theme.ts` | resolution: stored choice → the theme the boot stamped on `<html>` (`ThemeEnv.current()`) → the app default (`data-theme-default`, `ThemeEnv.appDefault()`) → OS; clearing and the OS listener answer the app default too; all side effects via injected `ThemeEnv` |
| `src/theme/ambient-slot.ts` | the module-scope slot holding the reader `useUi()` falls back to on the server — imports nothing, so a browser chunk pays nothing for it |
| `src/theme/ambient.ts` | the server's reader (`ambientUiContext`: request locale, zone, direction, translator), registered at import; `index.ts` imports it bare, and the `browser` field maps it to `ambient.browser.ts`, which answers the defaults and registers nothing |
| `src/error-registry.ts` | the `registerErrorCodes()` call, alone, so `errors.ts` is pure and the barrel's re-export of it costs a chunk nothing |
| `src/components/` | See [CATALOG.md](CATALOG.md)'s generated header for the component inventory and total; `PascalCase.tsx` (component convention overrides the repo's kebab-case) |
| `src/icons/glyphs/` | GENERATED: 1767 per-icon modules, `@ultimat3/ui/icons/<name>` → `icon<Name>` |
| `src/icons/build-icons.ts` | the generator + the pinned `LUCIDE_VERSION`; `LICENSE.lucide` is upstream's ISC text |
| `src/theme/brand.ts` | `defineTheme()` — the ONE brand-override seam; there is no SCSS `@use ... with ()` path. Merges a preset under the overrides, measures, emits at every level `theme.scss` does |
| `src/theme/brand-declarations.ts` | each slot's validation + its custom-property lines, in canonical order (colours, shadows, radius, font) |
| `src/theme/shadow-value.ts` | the shadow-value grammar a brand override must match |
| `src/theme/presets.ts` · `preset-shape.ts` · `preset-scifi.ts` | `THEME_PRESETS` (`scifi`), the `ThemePreset` shape + `FONT_SLOTS`, and the scifi data |
| `src/tokens/color-tokens.ts` | `COLOR_ROLES`, `CHART_ROLES`, the channel mirror — split from `tokens.ts` by size, re-exported by it |
| `src/tokens/colour-vision.ts` | Machado 2009 dichromacy simulation + CIE76 ΔE; `closestChartPair()` answers the pair to move |
| `src/tokens/_touch.scss` · `_effects.scss` | `--touch-target` + `touch-target` mixin; `glow-edge` and `grid-texture` (CSS only, static, withdrawn under `prefers-contrast: more` / `forced-colors`) |
| `src/tokens/contrast.ts` | WCAG ratios over the channel tokens; `contrast.test.ts` gates AA in both themes |
| `src/catalog/` | parses `components/*.tsx` into `CATALOG.md`; `bun run catalog` writes it, `catalog.test.ts` fails on drift |
| `src/roving.ts` | the pure rules of a keyboard group: navigable set, tab stop, who keeps their own arrows |
| `src/components/async-branch.ts` | the one `(pending, failed, empty, ready)` decision, plus the `reserve` box both the placeholder and the loaded content land in |
| `src/toast/toast-state.ts` | the toast queue's pure rules: dedupe, the visible cap, and what a tick may spend |
| `src/toast/toast-store.ts` | the same queue with a clock and the three pause holds; `ToastEnv` is the injected host |
| `src/toast/use-toasts.ts` | the Solid shell: the store's queue in a signal, subscribed from an effect so a server render never does |
| `src/form/form-touch.ts` | touched and dirty — progress through a form, never a second copy of its values |
| `src/tokens/contrast-pairs.ts` | every pairing a component renders, with its AA floor; read by `defineTheme()` and by `contrast.test.ts` |
| `src/form/field-path.ts` | the one path grammar, both directions — pure, and deliberately free of `../errors` so mapping an issue costs no chunk the error registry |
| `src/form/form-issue.ts` | the two readers of an issue: a local parse result, and whatever the server rejected with |
| `src/form/form-state.ts` | where an issue LANDS — the declared field, or the form |
| `src/form/form-binding.ts` | the submit state machine; the one place a `succeeded` exists |
| `src/form/use-form.ts` | the Solid shell: the same binding with its state in a signal |
| `src/form/form-values.ts` | `FormData` → the nested object the action's input schema declares |
| `src/form/field-binding.test.ts` | the WIRING, end to end: a rejection reaching `aria-invalid` and `aria-describedby` on the control it named |
| `src/sass-probe-fixture.ts` | TEST-ONLY: what Sass EMITS. `sass` is resolved from `packages/render`'s directory — never an import of render, never a second copy. `compileSheets(dir)` compiles every `*.module.scss` in one Sass run, keyed by file name: a test reading every sheet uses it, never `compileScssFile` per sheet |
| `src/components/button-classes.ts` | the keys of a button's look, asked by `Button` AND `<Link appearance="button">` (`link-classes.ts`). `Button` gets no `href` |
| `src/fake-dom-fixture.ts` | TEST-ONLY: a DOM where a disabled control refuses focus. Never exported from `index.ts` |
| `scripts/ui-barrel-bytes.test.ts` (repo root) | the build error behind the three claims above: the setter's byte ceiling, barrel-vs-deep-path parity, and the theme-toggle island's retained-module list — the last two read off the `minify: false` banners, never a byte allowance |
| `src/components/style-classes.test.ts` | the build error behind "every `styles['x']` a component names is declared in its own `.module.scss`" — under `bun test` a `.module.scss` import resolves to the file PATH, so no render can catch a dead class |

## Assumed peer contracts

`@ultimat3/money` → `formatMoney(amount, locale, options?)`; `@ultimat3/time` → `formatDateTime(at, { locale, zone, style?, dateStyle?, timeStyle?, hour12? })`, `formatDate` for `timeStyle: 'none'`. Each is a `format` prop's default (`money-view.ts`, `date-time-view.ts`): a changed signature is one line.

## Commands

```
bun test ./packages/ui/                   # from the repo root; the ./ matters
bun run --filter @ultimat3/ui typecheck
bun run --filter @ultimat3/ui catalog     # after any prop change — CATALOG.md is gated
bun run --filter @ultimat3/ui icons       # regenerate the glyph set (network; dev-only)
bun run --filter @ultimat3/ui icons --bump  # move LUCIDE_VERSION to the latest lucide-static, then regenerate
```

## Deep import

`@ultimat3/ui/icons/*` and `@ultimat3/ui/motion` resolve through the `exports` map; a `tsconfig` mapping `@ultimat3/*` to `packages/*/src` needs a more specific `paths` entry for each.

Why each rule above is shaped the way it is: [`docs/history/ui.md`](../../docs/history/ui.md).
