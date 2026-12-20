# @ultimat3/effects — boundary

Tier 5 (its floor: it imports `ui`, tier 4; `scripts/lib/tiers.ts`). Imports `core`, `money`, `ui`,
`ui/motion`; `core/render-nodes` from tests and fixtures only. Peers `solid-js`, `@solidjs/web`. Never
sideways, never upward (`bun run boundaries`). No framework package imports it: the CLI only writes
it into generated apps (`packages/cli/src/templates/island.ts`'s `EFFECT_ENTRIES`), and the two
tracked apps depend on it. Public API, per export: [README.md](README.md#every-export).

## Ideas only — never code

Every engine here is OURS. The reference libraries — named, with their verdicts, in
`docs/idea/18-build-vs-wrap.md` — are studied for behaviour and technique ONLY. One is MIT +
Commons Clause, which forbids redistributing "a ported version": **its source is never opened**;
study it running in a browser. No file here is copied, ported or transliterated from any of them.
GLSL is written from scratch from published maths (value noise, smoothstep falloff, CSS
gradient-line geometry). Provenance is a convention no check can see. Dependencies are checked:
an external package here needs a row in `scripts/lib/dependency-allowlist-data.ts`
(`bun run dependency-allowlist`), and `package.json` holds `@ultimat3/*` only; in app code the
`motion-adapter` guard refuses the shader libraries.

| Rule | Detail |
|---|---|
| Exports | `src/index.ts`, explicit, no `export *` |
| Errors | `src/errors.ts`, `EffectsInvalidValueError` (`X_EFFECTS_INVALID_VALUE`) from every prop screen (`props.ts`); never a bare `Error`. No code for "no WebGL2": it is a backend |
| Files | one responsibility each, < 200 lines, tests beside the source; an entry is `src/<entry>/` = `<Name>.tsx` (markup) + `<Name>.module.scss` + `<name>-view.ts` (the rules, pure) |
| Tier label | every root carries `data-effect-backend` (`static`/`css`/`canvas`/`webgl2`, `EFFECT_BACKENDS`), decided ONLY by `backend.ts`'s `pickBackend` |
| First frame | the server frame is computed by the same function as animated frame 0 (`meshPoints(0)`, `mosaicCell(c, r, 0)`, `dotsRamp(0) = 0`); the canvas never flashes in over a different picture |
| Colour | role tokens only: `var(--color-<role>)` in sheets and inline custom properties, `resolvePalette()` (resolved `--color-*` channels) for canvas and GLSL. Re-read on a theme change |
| Pause | frames run through `frameLoop` (`motion-port.ts`); on-screen is ui's `inView` (`visibility.ts`), never a second IntersectionObserver; a CSS-only entry's island pause is `css-pause.ts` (`data-effect-paused`, held by `_effect.scss`); `html[data-motion='paused']` is ui's global guard, landing them on frame 0 |
| Pixels | `EFFECT_PIXELS` is the one DPR floor/cap/pixel-ceiling token; no mount picks its own |
| Network | none, from any entry: `network-seal.test.ts` mounts all 14 components (17 cases: `ShaderBackground` once per preset and once with no WebGL2) for 1,000 frames with `fetch`, `XMLHttpRequest`, `WebSocket` and `navigator.sendBeacon` sealed |
| GLSL | only in `src/shader-background/presets/*.ts`, each loaded by its own literal `import()` (`load-preset.ts`); `shader-mount.ts` is lazy too (`shader-load.ts`). The vertex shader is duplicated per preset on purpose (a shared module would be a fourth chunk) |
| Bytes | `scripts/effects-bytes.test.ts`: the seven CSS-tier entries carry no client-only machinery; each island entry, `ShaderBackground`'s chunk and each preset chunk has a ceiling. Raise one with the measured bytes and the reason (`bun run budget-raises`) |
| Accessibility | the decorative layer (and any canvas) is `aria-hidden="true"`; content sits outside it |
| Tests | rules in `*-view.ts` (pure), wiring through `mount-harness-fixture.ts` (islands) and `@ultimat3/core/render-nodes` (server frame); `fake-host-fixture.ts` is the fake GL/2D/host. Fixtures are TEST-ONLY (`files` excludes `*-fixture.ts`) |

## Adding an entry

| Step | Where |
|---|---|
| the entry directory, three files | `src/<entry>/` |
| the export and its props type | `src/index.ts` |
| the seal | a row in `ENTRIES`, `src/network-seal.test.ts` |
| the byte claim | `CSS_TIER` or `ISLAND_CEILING_BYTES`, `scripts/effects-bytes.test.ts` |
| the catalogue | `bun run --filter @ultimat3/effects catalog` (CATALOG.md is gated by `catalog.test.ts`) |
| `x g island --effect` (only if it wraps a panel) | `EFFECT_ENTRIES`, `packages/cli/src/templates/island.ts` — the CLI's file |

Commands, from the repo root: `bun test ./packages/effects/` (the `./` matters), `bun run --filter @ultimat3/effects catalog`.
