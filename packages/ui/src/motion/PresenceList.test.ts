// PresenceList on the server path: every item in its own wrapper, in order, inside the list
// element asked for — plain markup, nothing animated.

import { describe, expect, test } from 'bun:test';
import { byTag, renderNodes } from '@ultimat3/core/render-nodes';
import { PresenceList } from './PresenceList';

const each = [{ id: 'a' }, { id: 'b' }];
const children = (item: () => { id: string }, key: string) => `${key}:${item().id}`;

describe('<PresenceList> — inert server render', () => {
  test('a ul of li, one per item, in order', () => {
    const nodes = renderNodes(PresenceList, { each, key: (i: { id: string }) => i.id, children });
    expect(byTag(nodes, 'ul').length).toBe(1);
    expect(byTag(nodes, 'li').length).toBe(2);
    const text = JSON.stringify(nodes);
    expect(text).toContain('a:a');
    expect(text.indexOf('a:a')).toBeLessThan(text.indexOf('b:b'));
  });

  test('as="ol" and as="div" render that list element', () => {
    const key = (i: { id: string }) => i.id;
    expect(byTag(renderNodes(PresenceList, { each, key, children, as: 'ol' }), 'ol').length).toBe(
      1,
    );
    const div = renderNodes(PresenceList, { each, key, children, as: 'div' });
    expect(byTag(div, 'div').length).toBe(3);
    expect(byTag(div, 'li')).toEqual([]);
  });
});

test('seeds its first rows inside a development Solid component', () => {
  const script = `
    import * as solid from 'solid-js';
    import { byTag, nodesOf } from './packages/core/src/render-nodes';
    import { installRenderLoader } from './packages/render/src/module-loader';
    import { setSolidRuntime } from './packages/ui/src/theme/runtime-slot';

    installRenderLoader();
    const { PresenceList } = await import('./packages/ui/src/motion/PresenceList');
    setSolidRuntime(solid);
    solid.createRoot((dispose) => {
      try {
        const out = solid.createComponent(PresenceList, {
          each: [{ id: 'initial' }],
          key: (item) => item.id,
          children: (item) => item().id,
        });
        const rows = byTag(nodesOf(out), 'li');
        if (rows.length !== 1 || !JSON.stringify(rows).includes('initial')) process.exitCode = 1;
      } finally {
        dispose();
      }
    });
  `;
  // The parent test process loads the server condition. The failure is specific to the
  // browser's development graph and requires Solid to enter the component's own scope.
  const child = Bun.spawnSync(
    [process.execPath, '--conditions=browser', '--conditions=development', '-e', script],
    {
      cwd: Bun.fileURLToPath(new URL('../../../../', import.meta.url)),
      stderr: 'pipe',
      timeout: 10_000,
    },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(0);
});
