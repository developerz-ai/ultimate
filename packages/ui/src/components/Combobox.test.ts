// The combobox's WIRING. A server render is `<input list>` over a `<datalist>` and nothing that
// needs script; mounted, the same input carries the ARIA combobox over a listbox. The suggestion
// pass runs once however many places read it. The filter's ranking is `combobox-filter.test.ts`'s,
// the keyboard's rules `combobox-keys.test.ts`'s, a real browser `ui-menu-combobox.e2e.test.ts`'s.

import '../theme/ambient';
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  attachRef,
  byTag,
  fire,
  nodesOf,
  one,
  type RenderNode,
  renderNodes,
  withAttr,
} from '@ultimat3/core/render-nodes';
import { browserSolid, runtimeOf, type Solid, syncRuntime } from '../browser-fake-fixture';
import { FakeElement } from '../fake-dom-fixture';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';
import { Combobox } from './Combobox';
import { type ComboboxOption, filterOptions } from './combobox-filter';

const CITIES = ['Berlin', 'Bern', 'Zürich', 'Basel'];

/** Options whose every `hint` read is counted: the filter reads it per option per pass. */
const counted = () => {
  const reads = { hint: 0 };
  const options = CITIES.map((value) =>
    Object.defineProperty({ value }, 'hint', {
      enumerable: true,
      get: () => {
        reads.hint += 1;
        return `city ${value}`;
      },
    }),
  ) as ComboboxOption[];
  return { options, reads };
};

const inputOf = (nodes: readonly RenderNode[]): RenderNode => one(byTag(nodes, 'input'), '<input>');

describe('Combobox, server render', () => {
  const OPTIONS = CITIES.map((value) => ({ value }));

  test('a native input over the datalist it names, and no role a script would have to answer', () => {
    const nodes = renderNodes(Combobox, { options: OPTIONS, name: 'city', value: 'Oslo' });
    const input = inputOf(nodes);
    expect(input.props).toMatchObject({ name: 'city', value: 'Oslo', type: 'text' });
    expect(input.props['list']).toBe(one(byTag(nodes, 'datalist'), '<datalist>').props['id']);
    for (const name of ['role', 'aria-expanded', 'aria-controls', 'aria-activedescendant']) {
      expect([name, input.props[name]]).toEqual([name, undefined]);
    }
    expect(withAttr(nodes, 'role', 'listbox')).toEqual([]);
  });

  test('a prefilled field still offers the other options, its own matches first', () => {
    const offered = byTag(
      renderNodes(Combobox, { options: OPTIONS, value: 'Basel' }),
      'option',
    ).map((node) => node.props['value']);
    expect(offered).toEqual(['Basel', 'Berlin', 'Bern', 'Zürich']);
  });

  test('`limit` caps the datalist, matches counted first', () => {
    const offered = byTag(
      renderNodes(Combobox, { options: OPTIONS, value: 'z', limit: 2 }),
      'option',
    ).map((node) => node.props['value']);
    expect(offered).toEqual(['Zürich', 'Berlin']);
  });
});

describe('Combobox, mounted', () => {
  afterEach(clearSolidRuntime);

  const OPTIONS = [
    { value: 'Berlin', hint: 'Germany' },
    { value: 'Bern', hint: 'Switzerland' },
    { value: 'Oslo' },
  ];

  /** The input as a browser's: a value, and events that reach the handlers the node carries. */
  const mount = (props: Record<string, unknown> = {}) => {
    const { runtime } = syncRuntime();
    setSolidRuntime(runtime);
    const nodes = renderNodes(Combobox, { options: OPTIONS, name: 'city', ...props });
    const heard: string[] = [];
    const element = Object.assign(new FakeElement('input'), {
      value: String(props['value'] ?? ''),
      dispatchEvent(event: Event): boolean {
        heard.push(`${event.type}${event.bubbles ? ' bubbles' : ''}`);
        const handler = event.type === 'input' ? 'onInput' : 'onChange';
        fire(inputOf(nodes), handler, { currentTarget: element });
        return true;
      },
    });
    attachRef(inputOf(nodes), element);
    return { nodes, element, heard };
  };

  test('the listbox replaces the datalist and the input names it: one list at a time', () => {
    const { nodes } = mount();
    const input = inputOf(nodes);
    const listbox = one(withAttr(nodes, 'role', 'listbox'), 'listbox');
    expect(input.props['list']).toBeUndefined();
    expect(byTag(nodes, 'datalist')).toEqual([]);
    expect(input.props).toMatchObject({
      role: 'combobox',
      'aria-autocomplete': 'list',
      'aria-expanded': 'false',
      'aria-controls': listbox.props['id'],
      // Still the one that posts: the name never moves to a hidden copy.
      name: 'city',
    });
    expect(listbox.props['hidden']).toBe(true);
  });

  test('an option is named by its value and described by its hint', () => {
    const { nodes } = mount();
    const [berlin, , oslo] = withAttr(nodes, 'role', 'option');
    const id = String(berlin?.props['id']);
    expect(berlin?.props['aria-labelledby']).toBe(`${id}-label`);
    expect(berlin?.props['aria-describedby']).toBe(`${id}-hint`);
    expect(oslo?.props['aria-describedby']).toBeUndefined();
  });

  test('a pick writes the text and is heard as the browser’s own: input, then change', () => {
    const filtered: string[] = [];
    const { nodes, element, heard } = mount({
      onFilter: (query: string) => filtered.push(query),
    });
    const bern = one(withAttr(nodes, 'role', 'option').slice(1, 2), 'Bern');
    fire(bern as never, 'onClick', {});
    expect(element.value).toBe('Bern');
    // Bubbling, so a form listening for changes hears a pick from this list too.
    expect(heard).toEqual(['input bubbles', 'change bubbles']);
    // `change` reports at once and drops the keystroke's timer: told once, not twice.
    expect(filtered).toEqual(['Bern']);
  });

  test('a press on a row keeps focus in the field', () => {
    const { nodes } = mount();
    const row = one(withAttr(nodes, 'role', 'option').slice(0, 1), 'a row');
    let prevented = 0;
    fire(row as never, 'onMouseDown', { preventDefault: () => (prevented += 1) });
    expect(prevented).toBe(1);
  });
});

describe('Combobox under a real Solid runtime', () => {
  let solid: Solid;
  beforeAll(async () => {
    solid = await browserSolid();
  });
  afterEach(clearSolidRuntime);

  test('the datalist, the status and its count share one filter pass', () => {
    const { options, reads } = counted();
    const matched = filterOptions(options, 'ber');
    const pass = reads.hint;
    expect(matched.length).toBe(2);

    setSolidRuntime(runtimeOf(solid));
    reads.hint = 0;
    let output: unknown;
    solid.createRoot((dispose) => {
      output = Combobox({ options, value: 'ber', 'aria-label': 'City' });
      dispose();
    });
    expect(byTag(nodesOf(output), 'option')).toHaveLength(CITIES.length);
    // One pass, plus the one `label={option.hint}` each rendered suggestion reads: all of them,
    // the matches first (`nativeSuggestions`).
    expect(reads.hint).toBe(pass + CITIES.length);
  });

  test('typing narrows the listbox at once, whoever holds `value`, and one pass serves it', () => {
    setSolidRuntime(runtimeOf(solid));
    const { options, reads } = counted();
    let output: unknown;
    let owner: ReturnType<Solid['getOwner']> = null;
    let dispose = (): void => {};
    solid.createRoot((done) => {
      dispose = done;
      owner = solid.getOwner();
      output = Combobox({ options, 'aria-label': 'City' });
    });
    solid.flush();
    const nodes = (): RenderNode[] => solid.runWithOwner(owner, () => nodesOf(output));
    const rows = (): unknown[] =>
      byTag(withAttr(nodes(), 'role', 'option'), 'div').map(
        (node) => node.props['aria-labelledby'],
      );
    expect(rows()).toHaveLength(CITIES.length);

    const field = inputOf(nodes());
    reads.hint = 0;
    filterOptions(options, 'ber');
    const pass = reads.hint;
    reads.hint = 0;
    fire(field, 'onInput', { currentTarget: { value: 'ber' } });
    solid.flush();
    // Read before the walk below, which reads each drawn row's hint again.
    expect(reads.hint).toBe(pass);
    expect(rows()).toHaveLength(2);
    dispose();
  });
});
