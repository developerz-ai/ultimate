// `x g island <name>` — the one file on a route that ships JavaScript.
//
// Not a ninth primitive and not a component generator: an island is a client ENTRY POINT, so what
// the scaffold has to get right is the filename (the bundler discovers by it), the `mount` export
// (the hydration runtime calls it by name) and what `mount` DOES — Solid's `render`, the one client
// shape the island build compiles. All three are pinned by the emitted test, which builds the chunk
// and mounts it.

import { trimTrailingSlashes } from '@ultimat3/core';
import { BadFlagError } from '../errors';
import { loadVersion } from '../version-loader';
import type { GeneratedFile } from './naming';
import { camel, kebab, pascal } from './naming';

/**
 * The `@ultimat3/effects` entries `--effect` wraps the island's panel in: each takes children and
 * nothing else it must be given, so the scaffold is the smallest honest use. The rest (`EffectCanvas`
 * wants a `draw` and a `fallback`; `Marquee`, `TextReveal` and `CountUp` take no children) are
 * written by hand against `wiki/Effects.md`.
 */
export const EFFECT_ENTRIES = {
  aurora: 'Aurora',
  'gradient-orbs': 'GradientOrbs',
  'mosaic-grid': 'MosaicGrid',
  'grid-glow': 'GridGlow',
  noise: 'Noise',
  'shader-background': 'ShaderBackground',
  'spotlight-card': 'SpotlightCard',
  tilt: 'Tilt',
  'glass-surface': 'GlassSurface',
  shimmer: 'Shimmer',
} as const;

export type EffectEntry = keyof typeof EFFECT_ENTRIES;

export interface IslandOptions {
  /** Directory the entry lands in, app-root-relative and POSIX — normally a route's own folder. */
  readonly dir: string;
  /** Wrap the panel in this `@ultimat3/effects` entry (`x g island <name> --effect aurora`). */
  readonly effect?: EffectEntry | undefined;
}

/**
 * `join(import.meta.dir, '..', …)` back to the app root, one hop per directory segment. The
 * emitted test names the island app-root-relative because that is how `discoverIslands` reports it,
 * so the two spellings have to agree or `mountIsland` reports a file it did not build.
 */
export const upToAppRoot = (dir: string): string =>
  dir
    .split('/')
    .filter((part) => part.length > 0)
    .map(() => "'..'")
    .join(', ');

const islandSource = (name: string, effect?: EffectEntry): string => {
  const Name = pascal(name);
  const Effect = effect === undefined ? undefined : EFFECT_ENTRIES[effect];
  return `// ${Name}: the interactive half of an otherwise static page, and the only module on this
// route the browser downloads.
//
// The page names this file by SPECIFIER, never by import:
//   const ${Name} = island({ src: './${name}.island.tsx', props: ['label'] });
// A string has no import edge, so nothing follows one into this file and the page's bundle graph
// stays the page's (axiom 6). WHEN it wakes is the route's \`hydrate\`, never a declaration here.

import type { JSX } from '@solidjs/web';
import { render } from '@solidjs/web';
${Effect === undefined ? '' : 'import { ' + Effect + " } from '@ultimat3/effects';\n"}import { mountOver } from '@ultimat3/render/client';
${Effect === undefined ? '' : "import { setSolidRuntime } from '@ultimat3/ui';\n"}${Effect === undefined ? "import { createSignal } from 'solid-js';" : "import {\n  createContext,\n  createEffect,\n  createMemo,\n  createRoot,\n  createSignal,\n  getOwner,\n  onCleanup,\n  runWithOwner,\n  untrack,\n  useContext,\n} from 'solid-js';"}
import styles from './${name}.module.scss';

/** What the server sends. Declared here AND in the page's \`island({ props })\` — both, or neither. */
export interface ${Name}Props {
  /** Already translated: this runs in the browser, where \`t()\`'s catalog is not. */
  readonly label: string;
}

/**
 * Solid, and not hand-written DOM: reactivity is a COMPILE-time contract that
 * \`@solidjs/babel-plugin\` fulfils inside the island build, which is what makes \`count()\` read
 * below update that one text node and nothing around it. A component written against an eager JSX factory reads every signal
 * once and never again — it renders, and then it is a photograph.
 */
function ${Name}(props: ${Name}Props): JSX.Element {
  const [count, setCount] = createSignal(0);
  ${Effect === undefined ? 'return (' : 'const panel = ('}
    <p class={styles.panel}>
      <button type="button" class={styles.trigger} onClick={() => setCount(count() + 1)}>
        {props.label}
      </button>
      <output data-role="count">{count()}</output>
    </p>
  );${Effect === undefined ? '' : '\n  return <' + Effect + '>{panel}</' + Effect + '>;'}
}

/**
 * The one export the hydration runtime calls — \`import(entry).then((m) => m.mount(el, props))\`.
 * \`el\` is the wrapper the page rendered, with the server's own markup already inside it.
 *
 * \`mountOver\` clears that markup for the live render (Solid's \`render\` APPENDS, so it would
 * otherwise stay on screen above a second copy) and puts it BACK if the render throws: a broken
 * island shows what the server sent, not a blank box, and the throw still reaches the runtime,
 * which marks the root \`data-x-failed\` for the error reporter.
 */
export function mount(el: HTMLElement, props: ${Name}Props): () => void {
${Effect === undefined ? '' : '  // The effect reaches the reactive graph through the runtime an entry registers.\n  setSolidRuntime({\n    createContext,\n    useContext,\n    createSignal,\n    createMemo,\n    createEffect,\n    onCleanup,\n    createRoot,\n    getOwner,\n    runWithOwner,\n    untrack,\n  });\n'}  // Solid's \`render\` answers its disposer; returning it is what lets the client router and
  // \`@ultimat3/testing\` stop this island — its timers included — when they are done with it.
  return mountOver(el, (root) => render(() => <${Name} {...props} />, root));
}
`;
};

const islandStyle =
  (): string => `// Semantic tokens only — a raw hex here is refused by the boundaries step, not by lint — a dark-theme bug and
// a lint failure. Scoped by the island build, with the class names the server hashed.
@use '@ultimat3/ui/tokens' as tokens;

.panel {
  display: flex;
  align-items: center;
  gap: tokens.space(2);
}

.trigger {
  padding: tokens.space(2);
  border-radius: tokens.radius('sm');
  background: tokens.role('surface-raised');
  color: tokens.role('fg');
}
`;

const islandTest = (
  name: string,
  dir: string,
): string => `// The island the browser actually runs, in every state its manifest declares: built once for
// this file with the same \`buildIslands\` that \`x build\` and \`x dev\` use, imported the way the
// hydration runtime imports it, and driven against a DOM small enough to read.
//
// Importing the module and asserting \`typeof mount === 'function'\` proves the file exists, and a
// file that exists is exactly what ships dead: a renamed export, a dropped handler and a signal
// that never reaches the DOM all pass that test and none of them survive this one.

import { join } from 'node:path';
import { buildIslands } from '@ultimat3/cli';
import { describeIslandState, expect, test } from '@ultimat3/testing';
import { ${camel(name)}States } from './${name}.island.states';

// One block per declared state: \`describeIslandState\` mounts it before the block's first test
// and disposes it after the last. The props are the manifest's own — what
// \`x shot --island ${name}\` photographs — so the picture and the test are of one component.
const island = {
  build: buildIslands,
  root: join(import.meta.dir, ${upToAppRoot(dir)}),
  // What the server rendered inside the island's wrapper. \`mount\` replaces it.
  shell: '<span>shell</span>',
};

describeIslandState(${camel(name)}States, 'idle', island, (mounted) => {
  test('mount replaces the server shell with the labelled control', () => {
    expect(mounted().find('span')).toBeNull();
    expect(mounted().text('button')).toBe('Open');
    // Solid compiles to real DOM calls; a chunk that fell back to the classic React factory names
    // a global that is not in it, and \`Bun.build\` answers \`success: true\` over that all the same.
    expect(mounted().code).not.toMatch(/\\bReact\\b/);
  });

  test('a click reaches the DOM through the signal', () => {
    expect(mounted().text('[data-role="count"]')).toBe('0');
    // \`false\` means no handler ran — an island whose onClick never reached the DOM looks identical
    // to a selector typo otherwise.
    expect(mounted().fire('button', 'click')).toBe(true);
    expect(mounted().text('[data-role="count"]')).toBe('1');
  });
});

describeIslandState(${camel(name)}States, 'long-label', island, (mounted) => {
  test('the label arrives whole, and the control still counts from zero', () => {
    // Whether it FITS is a picture's question — \`x shot --island ${name} --state long-label\`.
    // What a test can say is that the island was handed this state's own text, not the idle one's.
    expect(mounted().text('button')).toBe('Abrechnungseinstellungen anzeigen');
    expect(mounted().text('[data-role="count"]')).toBe('0');
  });
});
`;

/**
 * The states file beside the entry, and it ships WITH the island rather than after it: `x verify`'s
 * `boundaries` step refuses an island that declares none (`guards/island-without-states.ts`), so a
 * generator that wrote only the component would scaffold a file that fails the app's own gate on
 * the next command. The second state is the point of the whole mechanism — a label a translation
 * is three times as long in is a state nobody can reach by clicking in the locale they develop in.
 */
const islandStates = (name: string, dir: string): string => {
  const Name = pascal(name);
  return `// The states \`${name}\` can be photographed in. \`x shot --island ${name} --json\` takes one
// picture per state per theme into \`.x/shot/island/${name}/\`, and the states worth declaring are
// the ones a running app will not produce on request.
//
// PURE DATA. No JSX, no \`solid-js\`, and the one import below is \`import type\`, which
// \`verbatimModuleSyntax\` erases entirely — the command that takes the pictures has to know the
// complete expected list before a browser exists. \`X_TEST_ISLAND_STATES_NOT_PURE\` is the refusal.
//
// The labels are literals here and that is not a \`t()\` violation: an island's props cross the seam
// as JSON inside the document, so the SERVER translates and the browser is handed text.

import { defineIslandStates } from '@ultimat3/testing';
import type { ${Name}Props } from './${name}.island';

export const ${camel(name)}States = defineIslandStates({
  island: '${dir}/${name}.island.tsx',
  states: [
    {
      id: 'idle',
      title: 'the first paint, before anything has been clicked',
      props: { label: 'Open' } satisfies ${Name}Props,
    },
    {
      id: 'long-label',
      title: 'the label a translation is three times as long in',
      note: 'you cannot reach this by clicking: it needs a locale whose word for this is long, and the one this was written in is not it',
      props: { label: 'Abrechnungseinstellungen anzeigen' } satisfies ${Name}Props,
    },
  ],
});
`;
};

/**
 * The island imports `@ultimat3/effects`, so the app declares it: a `merge: 'json'` entry on the
 * root manifest, which adds the one key where the file keeps it sorted and leaves a held one alone.
 * Exact-pinned like every `@ultimat3/*` (`shapes/landing-motion.ts`'s `effectsDependency`).
 */
const effectsDependency = (): GeneratedFile => ({
  path: 'package.json',
  contents: `${JSON.stringify({ dependencies: { '@ultimat3/effects': loadVersion() } })}\n`,
  merge: 'json',
});

export function islandFiles(rawName: string, options: IslandOptions): readonly GeneratedFile[] {
  const name = kebab(rawName);
  if (options.effect !== undefined && !Object.hasOwn(EFFECT_ENTRIES, options.effect)) {
    const entries = Object.keys(EFFECT_ENTRIES);
    throw new BadFlagError({
      flag: 'effect',
      command: 'g island',
      reason: `"${options.effect}" is no entry that wraps a panel — one of: ${entries.join(', ')}`,
      fix: `x g island ${name} --effect ${entries[0]}`,
    });
  }
  const dir = trimTrailingSlashes(options.dir);
  return [
    { path: `${dir}/${name}.island.tsx`, contents: islandSource(name, options.effect) },
    { path: `${dir}/${name}.module.scss`, contents: islandStyle() },
    { path: `${dir}/${name}.island.states.ts`, contents: islandStates(name, dir) },
    { path: `${dir}/${name}.island.test.ts`, contents: islandTest(name, dir) },
    ...(options.effect === undefined ? [] : [effectsDependency()]),
  ];
}
