// `Menu` with no `open`: links and form posts in a platform `popover`. The server render is asked
// what a reader with no script gets — a button that names a panel in the document, real hrefs,
// real forms, no `menu` role promising arrow keys nothing answers — and a mounted one what the
// enhancement adds. `ui-menu-combobox.e2e.test.ts` asks a real Chrome the rest.

import '../theme/ambient';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  attachRef,
  byTag,
  fire,
  one,
  type RenderNode,
  renderNodes,
  withAttr,
} from '@ultimat3/core/render-nodes';
import { syncRuntime } from '../browser-fake-fixture';
import { compileScssFile } from '../sass-probe-fixture';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';
import { Menu } from './Menu';

type Control = Readonly<Record<string, unknown>>;

const ENTRIES = [
  { id: 'edit', label: 'Edit', href: '/posts/7/edit' },
  { id: 'copy', label: 'Duplicate', action: '/posts/copy', fields: { id: '7', from: 'menu' } },
  { id: 'old', label: 'Archive', href: '/posts/7/archive', disabled: true },
  { id: 'rm', label: 'Delete', action: '/posts/delete', destructive: true },
];

const render = (
  extra: Record<string, unknown> = {},
): { control: Control; nodes: readonly RenderNode[] } => {
  const seen: Control[] = [];
  const nodes = renderNodes(Menu, {
    items: ENTRIES,
    label: 'Post actions',
    trigger: (control: Control) => {
      seen.push(control);
      return 'More';
    },
    ...extra,
  });
  expect(seen).toHaveLength(1);
  return { control: seen[0] ?? {}, nodes };
};
const panelOf = (nodes: readonly RenderNode[]): RenderNode =>
  one(withAttr(nodes, 'popover', 'auto'), 'the panel');

describe('Menu of links and posts, server render', () => {
  test('the trigger names a panel that IS in the document, closed or not', () => {
    const { control, nodes } = render();
    expect(control['popovertarget']).toBe(panelOf(nodes).props['id']);
    expect(String(control['id'])).toContain(String(control['popovertarget']));
    expect(panelOf(nodes).props['aria-label']).toBe('Post actions');
  });

  test('each address is judged once, however many entries: a table draws a menu per row', () => {
    let reads = 0;
    const items = Array.from({ length: 12 }, (_, at) => ({
      id: `e${String(at)}`,
      label: 'Open',
      get href() {
        reads += 1;
        return `/posts/${String(at)}`;
      },
    }));
    render({ items });
    expect(reads).toBe(items.length);
  });

  test('no role promises a keyboard nothing answers yet: a named group of links and buttons', () => {
    const { control, nodes } = render();
    expect(panelOf(nodes).props['role']).toBe('group');
    expect(withAttr(nodes, 'role', 'menu')).toEqual([]);
    expect(withAttr(nodes, 'role', 'menuitem')).toEqual([]);
    expect(control['aria-haspopup']).toBeUndefined();
    // Every entry is a Tab stop: with no script there are no arrows to reach a second one.
    const tabindexes = [...byTag(nodes, 'a'), ...byTag(nodes, 'button')].map(
      (node) => node.props['tabindex'],
    );
    expect(tabindexes.every((value) => value === undefined)).toBe(true);
  });

  test('`aria-expanded` is the browser’s: a server-written one would never change', () => {
    expect(Object.keys(render().control)).not.toContain('aria-expanded');
  });

  test('a link is an anchor and a post is a form carrying its fields', () => {
    const { nodes } = render();
    expect(byTag(nodes, 'a').map((node) => node.props['href'])).toEqual(['/posts/7/edit']);
    const forms = byTag(nodes, 'form');
    expect(forms.map((node) => [node.props['method'], node.props['action']])).toEqual([
      ['post', '/posts/copy'],
      ['post', '/posts/delete'],
    ]);
    expect(
      withAttr(nodes, 'type', 'hidden').map((node) => [node.props['name'], node.props['value']]),
    ).toEqual([
      ['id', '7'],
      ['from', 'menu'],
    ]);
    expect(withAttr(nodes, 'type', 'submit')).toHaveLength(2);
  });

  test('a disabled entry goes nowhere: a disabled button, whatever kind it was', () => {
    const { nodes } = render();
    const disabled = byTag(nodes, 'button').filter((node) => node.props['disabled'] === true);
    expect(disabled).toHaveLength(1);
    expect(disabled[0]?.props['type']).toBe('button');
  });

  test('a scheme a browser would execute is refused in an href and in an action alike', () => {
    const { nodes } = render({
      items: [
        { id: 'a', label: 'A', href: 'javascript:alert(1)' },
        { id: 'b', label: 'B', action: 'java\tscript:alert(1)' },
      ],
    });
    expect(byTag(nodes, 'a')).toEqual([]);
    expect(byTag(nodes, 'form')).toEqual([]);
    expect(byTag(nodes, 'button').map((node) => node.props['disabled'])).toEqual([true, true]);
  });

  test('opening lands on the first ENABLED entry, by `autofocus` inside the popover', () => {
    const { nodes } = render({
      items: [{ id: 'x', label: 'X', href: '/x', disabled: true }, ...ENTRIES],
    });
    const focused = nodes.filter((node) => node.props['autofocus'] === true);
    expect(focused.map((node) => node.props['href'])).toEqual(['/posts/7/edit']);
  });

  test('a menu of commands with no `open` is not this mode: the controlled one is untouched', () => {
    const nodes = renderNodes(Menu, {
      items: [{ id: 'edit', label: 'Edit', onSelect: () => {} }],
      open: true,
      onOpenChange: () => {},
      trigger: () => 'open',
      label: 'Actions',
    });
    expect(withAttr(nodes, 'popover', 'auto')).toEqual([]);
    expect(withAttr(nodes, 'role', 'menu')).toHaveLength(1);
  });
});

describe('Menu of links and posts, mounted', () => {
  afterEach(clearSolidRuntime);
  const mount = () => {
    setSolidRuntime(syncRuntime().runtime);
    return render();
  };

  test('the effect adds the menu roles and one Tab stop, and the trigger says so', () => {
    const { control, nodes } = mount();
    expect(panelOf(nodes).props['role']).toBe('menu');
    expect(control['aria-haspopup']).toBe('menu');
    expect(
      withAttr(nodes, 'role', 'menuitem').map((node) => [node.type, node.props['tabindex']]),
    ).toEqual([
      ['a', 0],
      ['button', -1],
      ['button', -1],
      ['button', -1],
    ]);
    // A `form` between a menu and its items breaks the ownership the roles need.
    expect(byTag(nodes, 'form').map((node) => node.props['role'])).toEqual(['none', 'none']);
  });

  test('the same elements before and after: the upgrade writes attributes and swaps nothing', () => {
    const shape = (nodes: readonly RenderNode[]): unknown[] =>
      nodes.map((node) => [node.type, node.props['class'], node.props['href']]);
    const server = shape(render().nodes);
    expect(shape(mount().nodes)).toEqual(server);
  });

  test('activating an entry closes the panel; a press between entries does not', () => {
    const { nodes } = mount();
    const calls: string[] = [];
    attachRef(panelOf(nodes), { hidePopover: () => calls.push('hide') });
    const target = (inside: boolean): unknown => ({ closest: () => (inside ? {} : null) });
    fire(panelOf(nodes), 'onClick', { target: target(false) });
    expect(calls).toEqual([]);
    fire(panelOf(nodes), 'onClick', { target: target(true) });
    expect(calls).toEqual(['hide']);
  });

  test('an engine with no popover keeps the panel in flow: closing it is a no-op, not a throw', () => {
    const { nodes } = mount();
    attachRef(panelOf(nodes), {});
    expect(() =>
      fire(panelOf(nodes), 'onClick', { target: { closest: () => ({}) } }),
    ).not.toThrow();
  });
});

describe('the Menu sheet', () => {
  const SHEET = Bun.fileURLToPath(new URL('./Menu.module.scss', import.meta.url));

  test('an item is a full touch target, and the open panel alone is laid out', async () => {
    const css = await compileScssFile(SHEET);
    expect(css).toMatch(/\.item\s*\{[^}]*min-block-size:\s*var\(--touch-target\)/);
    // `display` on the panel outside `:popover-open` beats the UA's `display: none` when closed.
    expect(css).toMatch(/\.panel:popover-open\s*\{[^}]*display:\s*flex/);
    expect(css.replace(/\.panel:popover-open\s*\{[^}]*\}/, '')).not.toMatch(
      /\.panel\s*\{[^}]*display/,
    );
  });
});
