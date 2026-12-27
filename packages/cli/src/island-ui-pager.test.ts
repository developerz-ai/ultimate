// A `Pagination` of links in a REAL island: another page is another `href`, never another link. The
// reader who pressed Next has the focus on it, and a link built again is focus on <body>.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { MountedIsland } from '@ultimat3/testing';
import { mountIsland } from '@ultimat3/testing';
import { buildIslands } from './island-bundle';
import type { FixtureApp } from './templates/island-fixture';
import { fixtureAppRoot } from './templates/island-fixture';

const FILE = 'apps/web/site/pager.island.tsx';
const RUNTIME =
  'createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup, runWithOwner, untrack, useContext';

const ISLAND = `import { ${RUNTIME} } from 'solid-js';
import { render } from '@solidjs/web';
import * as UI from '@ultimat3/ui';

export function mount(el: HTMLElement): () => void {
  UI.setSolidRuntime({ ${RUNTIME} });
  const [cursors, setCursors] = createSignal({ prev: null, next: 'b' });
  Object.assign(globalThis, { __pager: setCursors });
  return render(() => (
    <UI.Pagination nextCursor={cursors().next} prevCursor={cursors().prev}
      hrefFor={(cursor, direction) => '/posts?' + direction + '=' + cursor} />
  ), el);
}
`;

let app: FixtureApp | undefined;
let mounted: MountedIsland | undefined;
beforeAll(async () => {
  app = await fixtureAppRoot('ui-pager', [{ path: FILE, contents: ISLAND }]);
  mounted = await mountIsland({ build: buildIslands, root: app.path, file: FILE });
}, 60_000);
afterAll(() => {
  mounted?.[Symbol.dispose]();
  app?.[Symbol.dispose]();
  Reflect.deleteProperty(globalThis, '__pager');
});

test('unit · a link of a pager stays the same one while it has a page to go to', () => {
  const island = mounted ?? expect.unreachable('not mounted');
  const go = (prev: string | null, next: string | null): void => {
    Reflect.get(globalThis, '__pager')({ prev, next });
    island.flush();
  };
  const link = (rel: 'next' | 'prev') => island.find(`a[rel="${rel}"]`);
  const next = link('next') ?? expect.unreachable('no Next');
  expect([next.getAttribute('href'), link('prev')]).toEqual(['/posts?next=b', null]);

  go('a', 'c');
  const prev = link('prev') ?? expect.unreachable('no Previous');
  expect([link('next') === next, next.getAttribute('href')]).toEqual([true, '/posts?next=c']);
  go('b', 'd');
  expect([link('prev') === prev, prev.getAttribute('href')]).toEqual([true, '/posts?prev=b']);

  // The last page: a disabled button, as ever, and a link again with a page after it.
  go('c', null);
  expect([link('next'), island.find('button')?.disabled]).toEqual([null, true]);
  go('b', 'd');
  expect([link('next')?.getAttribute('href'), island.find('button')]).toEqual([
    '/posts?next=d',
    null,
  ]);
});
