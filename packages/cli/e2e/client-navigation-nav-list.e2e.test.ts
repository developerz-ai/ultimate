// A `NavList` and a `BottomNav` in an island that outlives the page (a persisted shell), as real Solid
// draws them: a new `currentHref` moves the mark and nothing else, so the link just pressed is the same
// node with its focus, and a group the reader opened stays open. No browser: the island is the CLI's own
// build, mounted by `@ultimat3/testing`.
//
//   bun test ./packages/cli/e2e/client-navigation-nav-list.e2e.test.ts

import { expect, test } from 'bun:test';
import { mountIsland } from '@ultimat3/testing';
import { buildIslands } from '../src/island-bundle';
import { fixtureAppRoot } from '../src/templates/island-fixture';

const FILE = 'apps/web/site/shell-nav.island.tsx';
const SOLID =
  'createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup, runWithOwner, untrack, useContext';
const ISLAND = `import { ${SOLID} } from 'solid-js';
import { render } from '@solidjs/web';
import { BottomNav, NavList, setSolidRuntime } from '@ultimat3/ui';

const group = (label, ...hrefs) =>
  ({ label, collapsible: true, items: hrefs.map((href) => ({ label: href, href })) });

export function mount(el) {
  setSolidRuntime({ ${SOLID} });
  const [page, setPage] = createSignal('/');
  Object.assign(globalThis, { __go: setPage });
  return render(() => <>
    <NavList
      currentHref={page()}
      items={[{ label: '/', href: '/' }, group('Work', '/runs', '/deploys'), group('Team', '/people')]}
    />
    <BottomNav currentHref={page()} label="Main" items={['/', '/runs'].map((href) => ({ label: href, href, icon: null }))} />
  </>, el);
}
`;

test('another page moves the mark of a mounted NavList and BottomNav, and redraws neither', async () => {
  using app = await fixtureAppRoot('shell-nav', [{ path: FILE, contents: ISLAND }]);
  using island = await mountIsland({
    build: buildIslands,
    root: app.path,
    file: FILE,
    globals: { __go: undefined },
  });
  const go = (href: string): void => {
    Reflect.get(globalThis, '__go')(href);
    island.flush();
  };
  const marked = (): unknown[] =>
    island
      .all('a')
      .filter((link) => link.getAttribute('aria-current') === 'page')
      .map((link) => link.getAttribute('href'));
  const open = (): boolean[] => island.all('details').map((group) => group.hasAttribute('open'));
  const nodes = [...island.all('a'), ...island.all('details')];
  expect([marked(), open()]).toEqual([
    ['/', '/'],
    [false, false],
  ]);

  // The reader opens a group and goes to a page of the other one.
  island.all('details')[1]?.setAttribute('open', '');
  go('/runs/7');
  expect([marked(), open()]).toEqual([
    ['/runs', '/runs'],
    [true, true],
  ]);
  go('/people');
  expect([marked(), open()]).toEqual([
    ['/people', '/'],
    [false, true],
  ]);
  const after = [...island.all('a'), ...island.all('details')];
  expect(after.map((node, index) => node === nodes[index])).toEqual(nodes.map(() => true));
}, 60_000);

/** One store's array behind both, changed where it stands: nobody hands either a new list. */
const SHRINKS = `import { createStore, ${SOLID} } from 'solid-js';
import { render } from '@solidjs/web';
import { BottomNav, NavList, setSolidRuntime } from '@ultimat3/ui';

export function mount(el) {
  setSolidRuntime({ ${SOLID} });
  const [links, set] = createStore(['/', '/runs', '/runs/new'].map((href) => ({ label: href, href, icon: null })));
  Object.assign(globalThis, { __go: () => set((list) => { list.pop(); }) });
  return render(() => <>
    <NavList currentHref="/runs/new" items={links} />
    <BottomNav currentHref="/runs/new" label="Main" items={links} />
  </>, el);
}
`;

test('a link taken off the end of a store gives its mark to the next best one', async () => {
  using app = await fixtureAppRoot('shell-nav-shrinks', [{ path: FILE, contents: SHRINKS }]);
  using island = await mountIsland({
    build: buildIslands,
    root: app.path,
    file: FILE,
    globals: { __go: undefined },
  });
  const marked = (): unknown[] =>
    island
      .all('a')
      .filter((link) => link.getAttribute('aria-current') === 'page')
      .map((link) => link.getAttribute('href'));
  expect(marked()).toEqual(['/runs/new', '/runs/new']);
  Reflect.get(globalThis, '__go')();
  island.flush();
  expect(island.all('a')).toHaveLength(4);
  expect(marked()).toEqual(['/runs', '/runs']);
}, 60_000);
