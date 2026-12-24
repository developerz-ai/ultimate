// The mark the boot runtime leaves on a field a person edits, executed: the one thing `mountOver`
// trusts. What a browser restores on Back is `island-mount-state.e2e.test.ts`'s, in a real Chrome.

import { afterEach, expect, test } from 'bun:test';
import { hydrateRuntime } from './hydrate';
import { ISLAND_EDITED_PROPERTY } from './island-mount';

type Heard = (event: { readonly isTrusted: boolean; readonly target: object }) => void;
const globals = globalThis as unknown as Record<string, unknown>;
const names = ['document', 'addEventListener', ISLAND_EDITED_PROPERTY];
const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
afterEach(() => {
  for (const [at, name] of names.entries()) {
    const was = before[at];
    if (was === undefined) Reflect.deleteProperty(globalThis, name);
    else Object.defineProperty(globalThis, name, was);
  }
});

test('a trusted `input` or `change` marks its field, once per tab; a dispatched one marks nothing', async () => {
  const heard: [type: string, listener: Heard, capture: unknown][] = [];
  // Another file of this run may have booted the runtime: this one is a tab that has not.
  Reflect.deleteProperty(globalThis, ISLAND_EDITED_PROPERTY);
  globals['document'] = { querySelectorAll: () => [] };
  globals['addEventListener'] = (type: string, listener: Heard, capture: unknown): void => {
    heard.push([type, listener, capture]);
  };
  const html = hydrateRuntime([{ islandId: 'x1', strategy: 'visible', entry: '/x1.js' }]);
  const body = html.replace(/^<script[^>]*>|<\/script>$/gi, '');
  // Twice, as the client router runs it over every body it swaps in.
  for (const run of [1, 2]) {
    await import(`data:text/javascript,${encodeURIComponent(`${body}\n// ${String(run)}`)}`);
  }
  // Captured on the window: before any handler of the page can stop it.
  expect(heard.map(([type, , capture]) => [type, capture])).toEqual([
    ['input', true],
    ['change', true],
  ]);
  for (const [, listener] of heard) {
    const [mine, scripted] = [{}, {}];
    listener({ isTrusted: true, target: mine });
    listener({ isTrusted: false, target: scripted });
    expect([mine, scripted]).toEqual([{ [ISLAND_EDITED_PROPERTY]: 1 }, {}]);
  }
});
