// A toast region sits in an app's frame, so what `Toaster` imports is on every page. It drew the one
// action a toast MAY carry through `<Button>`, and `Button.tsx` and `Spinner.tsx` came with it
// (#1972). Built here as a browser chunk: the modules it keeps are read off the metafile, and its
// classes off the running chunk — under `bun test` a `.module.scss` import is the file's PATH, so a
// render in this process finds two buttons alike because neither has a class.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no directory-removal API; the entry is written inside this package, like
// `i18n-keys-shake.test.ts`', so the build resolves it from here.
import { rm } from 'node:fs/promises';
// why: Bun ships no path API, and the metafile names its inputs relative to the process's cwd.
import { join, relative, resolve } from 'node:path';
import { byTag, nodesOf, renderNodes } from '@ultimat3/core/render-nodes';
import type { BunPlugin } from 'bun';
import { INERT_TOAST_ENV, toastStore } from '../toast/toast-store';
import { TONES } from './variants';

const SRC = resolve(import.meta.dir, '..');
const DIR = join(SRC, '..', '.tmp', `toaster-bundle-${process.pid}`);

afterAll(() => rm(DIR, { recursive: true, force: true }));

/** A class map that answers every key with itself, and JSX as the nodes `renderNodes` walks. */
const readable: BunPlugin = {
  name: 'readable-chunk',
  setup(build) {
    build.onLoad({ filter: /\.module\.scss$/ }, () => ({
      contents: 'export default new Proxy({}, { get: (_, key) => String(key) });',
      loader: 'js',
    }));
    build.onResolve({ filter: /\/jsx-(dev-)?runtime$/ }, () => ({
      path: 'nodes',
      namespace: 'readable-jsx',
    }));
    build.onLoad({ filter: /.*/, namespace: 'readable-jsx' }, () => ({
      contents:
        'export const jsx = (type, props) => ({ inert: true, type, props });\n' +
        'export { jsx as jsxs, jsx as jsxDEV };\n' +
        'export const Fragment = (props) => props.children;',
      loader: 'js',
    }));
  },
};

/** The chunk of an island that holds `names`, imported from the barrel as an app does. */
async function island(
  names: readonly string[],
): Promise<{ readonly path: string; readonly modules: readonly string[] }> {
  const entry = join(DIR, `${names.join('-')}.ts`);
  const barrel = JSON.stringify(join(SRC, 'index'));
  await Bun.write(entry, `export { ${names.join(', ')} } from ${barrel};\n`);
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'esm',
    metafile: true,
    plugins: [readable],
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const output = built.outputs[0];
  if (!built.success || output === undefined || built.metafile === undefined) {
    return expect.unreachable(`${entry} did not bundle: ${built.logs.map(String).join('; ')}`);
  }
  const path = join(DIR, `${names.join('-')}.chunk.js`);
  await Bun.write(path, await output.text());
  const modules = Object.values(built.metafile.outputs)
    .flatMap((one) => Object.entries(one.inputs))
    .filter(([, kept]) => kept.bytesInOutput > 0)
    .map(([input]) => relative(SRC, resolve(process.cwd(), input)));
  return { path, modules };
}

const BUTTON_MODULES = ['components/Button.tsx', 'components/Spinner.tsx'];

describe('an island that draws toasts', () => {
  test('keeps neither Button nor Spinner, whether or not a toast ever has an action', async () => {
    const [toaster, button] = await Promise.all([island(['Toaster']), island(['Button'])]);
    expect(toaster.modules).toContain('components/Toaster.tsx');
    expect(toaster.modules).toContain('components/button-classes.ts');
    expect(toaster.modules.filter((module) => BUTTON_MODULES.includes(module))).toEqual([]);
    // The control: an island that holds a `Button` keeps both, so the absence is not a misspelling.
    expect(BUTTON_MODULES.filter((module) => !button.modules.includes(module))).toEqual([]);
  }, 60_000);

  test("its action wears a small ghost <Button>'s classes, in every tone", async () => {
    const { path } = await island(['Toaster', 'Button']);
    const chunk: { readonly Toaster?: unknown; readonly Button?: unknown } = await import(path);
    /** The classes of the first button a component draws, and of the label inside it. */
    const worn = (component: unknown, props: Record<string, unknown>): readonly unknown[] => {
      const button = byTag(renderNodes(component, props), 'button')[0];
      return [button, ...byTag(nodesOf(button), 'span')].map((node) => node?.props['class']);
    };
    for (const tone of TONES) {
      const store = toastStore(INERT_TOAST_ENV);
      store.show({ message: 'Deleted', tone, action: { label: 'Undo', onAction: () => {} } });
      const action = worn(chunk.Toaster, { store, label: 'Notifications' });
      // Spelled once, so two buttons with no class at all are not a match.
      expect(action).toEqual([`button variant-ghost tone-${tone} size-sm`, 'label']);
      expect(action).toEqual(
        worn(chunk.Button, { size: 'sm', variant: 'ghost', tone, children: 'Undo' }),
      );
    }
  }, 60_000);
});
