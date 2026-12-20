# @ultimat3/effects

Server-rendered-first visual effects for Ultimate apps: six backgrounds, seven interaction and
text effects, and `EffectCanvas` for your own. Every entry renders a real frame on the server,
works with scripting off, honours reduced motion and `MotionToggle`, draws colour from role tokens
only, and makes zero network requests. Apps that never import it pay 0 B.

```sh
bun add @ultimat3/effects
```

```tsx
import { Aurora, ShaderBackground } from '@ultimat3/effects';
import type { JSX } from '@solidjs/web';

// CSS only: 0 B of JavaScript on a site/ page.
export const Hero = (props: { title: string }): JSX.Element => (
  <Aurora intensity={0.6}>
    <h1>{props.title}</h1>
  </Aurora>
);

// An island: WebGL2, else Canvas2D, else the server frame.
export const Backdrop = (props: { children: JSX.Element }): JSX.Element => (
  <ShaderBackground preset="mesh">{props.children}</ShaderBackground>
);
```

Guide: [Effects](https://github.com/developerz-ai/ultimate/wiki/Effects) · props: [CATALOG.md](CATALOG.md).

## Every export

`src/index.ts`, explicit, no `export *`. As of 2026-12: 14 components, 4 constants, 1 error class, 26 types.

| Component | Kind | Script | Props type |
|---|---|---|---|
| `Aurora` | background | none, CSS only | `AuroraProps` |
| `GradientOrbs` | background | CSS drift; an island adds the offscreen and hidden-tab pause | `GradientOrbsProps` |
| `GridGlow` | background | none, CSS only | `GridGlowProps` |
| `MosaicGrid` | background | island, Canvas2D | `MosaicGridProps` |
| `Noise` | background | none, static SVG filter | `NoiseProps` |
| `ShaderBackground` | background | island, WebGL2 else Canvas2D; one lazy chunk per preset | `ShaderBackgroundProps` |
| `CountUp` | text | island tween; the server renders the final value | `CountUpProps` |
| `Marquee` | interaction | none, CSS only | `MarqueeProps` |
| `Shimmer` | text | none, CSS only | `ShimmerProps` |
| `TextReveal` | text | none, CSS only | `TextRevealProps` |
| `GlassSurface` | surface | none, CSS only | `GlassSurfaceProps` |
| `SpotlightCard` | interaction | island, writes two custom properties | `SpotlightCardProps` |
| `Tilt` | interaction | island, pointer-driven | `TiltProps` |
| `EffectCanvas` | your own | island, your `draw` or `shader` | `EffectCanvasProps` = `EffectCanvasDrawProps` \| `EffectCanvasShaderProps` |

"none" is pinned at 0 B of client-only machinery, and every island at a byte ceiling, by
`scripts/effects-bytes.test.ts`. Every prop and its range: [CATALOG.md](CATALOG.md) (generated).

| Value / type | What it is |
|---|---|
| `EFFECT_BACKENDS` · `EffectBackend` | `['static', 'css', 'canvas', 'webgl2']`, the values of `data-effect-backend` |
| `SHADER_PRESETS` · `ShaderPreset` | `['mesh', 'grain', 'dots']` |
| `EFFECT_PIXELS` · `PixelBudget` | the one DPR floor (1), DPR cap (2) and backing-pixel ceiling (1920 × 1080 × 2) every canvas mount obeys |
| `EffectsInvalidValueError` · `EFFECTS_ERROR_CODES` · `EffectsErrorCode` | the package's one code, `X_EFFECTS_INVALID_VALUE` |
| `CanvasDraw` · `CanvasFrame` | `(ctx, { time, width, height, scale }) => void`. CSS pixels; the context is pre-scaled |
| `ShaderProgram` · `ShaderFrame` · `Uniform` | GLSL ES 3.00 `vertex` + `fragment`, `uniforms(frame)`; drawn as one triangle with no attributes (`gl_VertexID`). `ShaderFrame` is in backing pixels |
| `Rgb` | one resolved colour role, `[r, g, b]`, each 0..1 |

### `EffectCanvas`: an effect the catalogue lacks

`fallback` is required: it is the server frame, the reduced-motion frame and the no-GPU frame.
`draw` gets the resolved palette as a getter, re-read on a theme change, and returns the per-frame
function. Give `shader` (a lazy `import()`, so the GLSL is its own chunk) for WebGL2, `draw` as its
Canvas2D fallback.

```tsx
import { EffectCanvas } from '@ultimat3/effects';
import type { JSX } from '@solidjs/web';

export const Pulse = (props: { still: JSX.Element }): JSX.Element => (
  <EffectCanvas
    fallback={props.still}
    roles={['accent']}
    draw={(colours) => (ctx, frame) => {
      const [r, g, b] = colours()[0] ?? [0, 0, 0];
      const alpha = 0.5 + 0.5 * Math.sin(frame.time);
      ctx.fillStyle = `rgb(${r * 255} ${g * 255} ${b * 255} / ${alpha})`;
      ctx.fillRect(0, 0, frame.width, frame.height);
    }}
  />
);
```

`x g island <name> --effect <entry>` scaffolds an island wrapping one of the ten entries that
wrap a panel (`EFFECT_ENTRIES`, `packages/cli/src/templates/island.ts`: kebab-case, `aurora` …
`shimmer`; not `CountUp`, `Marquee`, `TextReveal` or `EffectCanvas`). A canvas or a WebGL
context in app code outside `EffectCanvas` is the `effect-without-fallback` guard's finding.

## The tier contract

Every root carries `data-effect-backend`:

| Value | When |
|---|---|
| `static` | reduced motion, `html[data-motion="paused"]`, or an entry whose frame does not animate |
| `css` | the server frame animates in CSS (any page, any island before it mounts) |
| `canvas` | an island with no WebGL2 (or an entry that only draws 2D) |
| `webgl2` | an island whose WebGL2 context compiled the program and is not lost |

## What it owns

| Module | Owns |
|---|---|
| `src/backend.ts` | the one backend decision (`pickBackend`) |
| `src/shader-mount.ts` | our WebGL2 mount: compile/link, uniforms, one full-screen triangle, context loss and restore, dispose. No GLSL |
| `src/canvas-mount.ts` | the Canvas2D twin: same clock, budget and loop |
| `src/effect-mount.ts` | what every animated entry's island effect calls: palette → backend → mount → relabel → release |
| `src/use-effect-mount.ts` | the Solid shell around it (signal + refs + one effect) |
| `src/css-pause.ts` · `src/use-css-pause.ts` | a CSS-only entry's island half: `data-effect-paused` offscreen or in a hidden tab, and the backend label. No canvas, no frame loop |
| `src/shader-load.ts` | the program and the WebGL2 mount, fetched together and lazily: only a shader entry names it |
| `src/visibility.ts` | on screen (ui's `inView`) AND in a visible tab: the one "worth animating" answer |
| `src/_effect.scss` | the frame every background shares: stacking root, decorative layer, canvas, the `data-effect-paused` hold |
| `src/effect-host.ts` · `src/motion-port.ts` | the browser, injected: `frameLoop`, `motionAllowed`, `onMotionChange` and `inView` from `@ultimat3/ui/motion` |
| `src/pixel-budget.ts` | `EFFECT_PIXELS`: the DPR floor, DPR cap and pixel ceiling, one token |
| `src/palette.ts` · `src/props.ts` | resolved role channels; the prop screens (`X_EFFECTS_INVALID_VALUE`) |
| `src/<entry>/` | `<Name>.tsx` (markup) + `<Name>.module.scss` + `<name>-view.ts` (the rules, pure) |
| `src/shader-background/presets/` · `load-preset.ts` | one GLSL ES 3.00 program per preset (`mesh`, `grain`, `dots`), each loaded by its own literal `import()`, so each is its own chunk |

## Boundary

Tier 5. Imports `@ultimat3/core` (and `core/render-nodes`, tests and fixtures only), `@ultimat3/money`,
`@ultimat3/ui` (and `ui/motion`). Peers: `solid-js`, `@solidjs/web`. Enforced by `bun run boundaries`.

## Errors

`X_EFFECTS_INVALID_VALUE` — a prop outside the range the entry can draw. "No WebGL2" is never an
error: it is a backend.
