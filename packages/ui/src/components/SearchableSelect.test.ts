// The searchable select's WIRING: a server render is a real `<select name>` and no listbox; under
// a real Solid runtime the effect swaps in the combobox, keeps focus, posts the chosen value
// through a second native select, and never posts what was typed. What a browser makes of that one,
// a reset and a refused submit, is `ui-searchable-select.e2e.test.ts`'s. `searchable-select-view.test.ts` holds
// the rules; this holds that the component hands them the right events.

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
import { browserSolid, runtimeOf, type Solid } from '../browser-fake-fixture';
import { FakeElement, installFakeDom, keydown } from '../fake-dom-fixture';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';
import { SearchableSelect } from './SearchableSelect';
import type { SearchableOption } from './searchable-select-view';

const ZONES: readonly SearchableOption[] = [
  { value: 'Europe/Berlin', label: 'Berlin', group: 'Europe' },
  { value: 'Europe/Zurich', label: 'Zürich', group: 'Europe' },
  { value: 'America/New_York', label: 'New York', group: 'America' },
];

/** The unseen select, and its options where `state` holds: `selected` is what the form sends. */
const sender = (nodes: readonly RenderNode[]): RenderNode => one(byTag(nodes, 'select'), 'select');
const posted = (nodes: readonly RenderNode[], state = 'selected'): unknown[][] => {
  const select = sender(nodes);
  return byTag(nodesOf(select.props['children']), 'option')
    .filter((option) => option.props[state] === true)
    .map((option) => [select.props['name'], option.props['value']]);
};

describe('SearchableSelect, server render', () => {
  test('a native select carrying the name, groups and the chosen option — no listbox', () => {
    const nodes = renderNodes(SearchableSelect, {
      name: 'tz',
      options: ZONES,
      value: 'Europe/Zurich',
    });
    const select = one(byTag(nodes, 'select'), '<select>');
    expect(select.props['name']).toBe('tz');
    expect(byTag(nodes, 'optgroup').map((node) => node.props['label'])).toEqual([
      'Europe',
      'America',
    ]);
    const selected = byTag(nodes, 'option').filter((node) => node.props['selected'] === true);
    expect(selected.map((node) => node.props['value'])).toEqual(['Europe/Zurich']);
    expect(withAttr(nodes, 'role', 'listbox')).toHaveLength(0);
    expect(withAttr(nodes, 'role', 'combobox')).toHaveLength(0);
  });

  test('with no value a disabled option stands first, or the browser would send the first zone', () => {
    const first = (props: object): unknown[] => {
      const nodes = renderNodes(SearchableSelect, { name: 'tz', options: ZONES, ...props });
      const [option] = byTag(nodes, 'option');
      return ['value', 'disabled', 'selected', 'children'].map((prop) => option?.props[prop]);
    };
    expect(first({ placeholder: 'Pick one' })).toEqual(['', true, true, 'Pick one']);
    expect(first({}).slice(0, 3)).toEqual(['', true, true]);
    expect(first({ value: 'Europe/Berlin' }).slice(0, 3)).toEqual(['', true, false]);
    // Several can be none of them.
    expect(first({ multiple: true }).slice(0, 2)).toEqual(['Europe/Berlin', false]);
  });

  test('a value naming no option is refused on the server too, the value named', () => {
    expect(() =>
      renderNodes(SearchableSelect, { name: 'tz', options: ZONES, value: 'Mars/Olympus' }),
    ).toThrow(/Mars\/Olympus/);
  });

  test('many values: a native multiple select', () => {
    const nodes = renderNodes(SearchableSelect, {
      name: 'tz',
      options: ZONES,
      multiple: true,
      value: ['Europe/Berlin', 'America/New_York'],
    });
    expect(one(byTag(nodes, 'select'), '<select>').props['multiple']).toBe(true);
    const selected = byTag(nodes, 'option').filter((node) => node.props['selected'] === true);
    expect(selected).toHaveLength(2);
  });
});

describe('SearchableSelect under a real Solid runtime', () => {
  let solid: Solid;
  beforeAll(async () => {
    solid = await browserSolid('development');
  });
  afterEach(clearSolidRuntime);

  /** An event, then the flush that lands its writes — a browser runs each event as its own task. */
  const act = (...args: Parameters<typeof fire>): void => {
    fire(...args);
    solid.flush();
  };

  /** `early` is the visitor's: it gets the select between the draw and the swap that replaces it. */
  const mount = async (
    props: Record<string, unknown>,
    focusSelect = false,
    early: (select: FakeElement) => void = () => {},
  ) => {
    setSolidRuntime(runtimeOf(solid));
    const field = new FakeElement('input');
    const form = new FakeElement('form');
    const focused: string[] = [];
    Object.assign(field, { focus: () => focused.push('combobox') });
    const selectElement = Object.assign(new FakeElement('select'), { form });
    const dom = installFakeDom(new FakeElement('div'));
    if (focusSelect) dom.document.activeElement = selectElement;
    let output: unknown;
    let owner: ReturnType<Solid['getOwner']> = null;
    let dispose = (): void => {};
    try {
      solid.createRoot((done) => {
        dispose = done;
        owner = solid.getOwner();
        output = SearchableSelect(props as never);
        // The ref the first render hands out is the select's — attached before the effect runs.
        attachRef(one(byTag(nodesOf(output), 'select'), '<select>'), selectElement);
      });
      // Island bootstrap flushes under its render owner, with the page still there.
      solid.runWithOwner(owner, solid.flush);
      early(selectElement);
      // The swap waits one microtask, for `mountOver` to put an earlier pick back.
      await Promise.resolve();
      solid.runWithOwner(owner, solid.flush);
    } finally {
      dom.restore();
    }
    const nodes = (): RenderNode[] => solid.runWithOwner(owner, () => nodesOf(output));
    const combobox = (): RenderNode =>
      one(withAttr(nodes(), 'role', 'combobox'), 'role="combobox"');
    // The field's ref, as Solid would hand it once the swap rendered it.
    attachRef(combobox(), field);
    return { nodes, combobox, field, focused, form, dispose: () => dispose() };
  };

  test('after the effect: a combobox, focus kept on the swap, the value posted hidden', async () => {
    const view = await mount({ name: 'tz', options: ZONES, value: 'Europe/Zurich' }, true);
    expect(byTag(view.nodes(), 'optgroup')).toHaveLength(0);
    expect(view.combobox().props['value']).toBe('Zürich');
    expect(view.combobox().props['name']).toBeUndefined();
    await Promise.resolve();
    expect(view.focused).toEqual(['combobox']);
    expect(posted(view.nodes())).toEqual([['tz', 'Europe/Zurich']]);
    view.dispose();
  });

  test('a pick put back before the swap is chosen, posted, and heard once', async () => {
    const heard: unknown[] = [];
    const onChange = (value: unknown) => heard.push(value);
    const pick =
      (...values: string[]) =>
      (select: FakeElement): void => {
        Object.assign(select, { selectedOptions: values.map((value) => ({ value })) });
        select.dispatch('change', {});
      };
    const one = await mount(
      { name: 'tz', options: ZONES, value: 'Europe/Berlin', onChange },
      false,
      pick('America/New_York'),
    );
    expect(one.combobox().props['value']).toBe('New York');
    expect(posted(one.nodes())).toEqual([['tz', 'America/New_York']]);
    one.dispose();
    const many = await mount(
      { name: 'tz', options: ZONES, multiple: true, onChange },
      false,
      pick('Europe/Berlin', 'Europe/Zurich'),
    );
    expect(posted(many.nodes())).toHaveLength(2);
    expect(heard).toEqual(['America/New_York', ['Europe/Berlin', 'Europe/Zurich']]);
    many.dispose();
  });

  test('disposed before the swap, it never swaps', async () => {
    setSolidRuntime(runtimeOf(solid));
    const dom = installFakeDom(new FakeElement('div'));
    try {
      let output: unknown;
      let end = (): void => {};
      solid.createRoot((done) => {
        end = done;
        output = SearchableSelect({ name: 'tz', options: ZONES } as never);
      });
      solid.flush();
      end();
      await Promise.resolve();
      solid.flush();
      expect(byTag(nodesOf(output), 'select')).toHaveLength(1);
    } finally {
      dom.restore();
    }
  });

  test('typing a non-option then blurring posts the previous value, never the text', async () => {
    const view = await mount({ name: 'tz', options: ZONES, value: 'Europe/Berlin' });
    act(view.combobox(), 'onInput', { currentTarget: { value: 'Atlantis' } });
    expect(view.combobox().props['value']).toBe('Atlantis');
    expect(posted(view.nodes())).toEqual([['tz', 'Europe/Berlin']]);
    act(view.combobox(), 'onBlur', {});
    expect(view.combobox().props['value']).toBe('Berlin');
    expect(posted(view.nodes())).toEqual([['tz', 'Europe/Berlin']]);
    view.dispose();
  });

  test('typing, arrows and Enter pick by value; the label shows, the value posts', async () => {
    const changes: string[] = [];
    const view = await mount({
      name: 'tz',
      options: ZONES,
      onChange: (v: string) => changes.push(v),
    });
    act(view.combobox(), 'onInput', { currentTarget: { value: 'zur' } });
    expect(view.combobox().props['aria-expanded']).toBe('true');
    const active = view.combobox().props['aria-activedescendant'];
    expect(
      one(withAttr(view.nodes(), 'id', String(active)), 'active row').props['data-value'],
    ).toBe('Europe/Zurich');
    const enter = keydown('Enter');
    act(view.combobox(), 'onKeyDown', enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(changes).toEqual(['Europe/Zurich']);
    expect(view.combobox().props['value']).toBe('Zürich');
    expect(view.combobox().props['aria-expanded']).toBe('false');
    expect(posted(view.nodes())).toEqual([['tz', 'Europe/Zurich']]);
    view.dispose();
  });

  test('changing an option label reranks the existing query without replacing options', async () => {
    const [label, setLabel] = solid.createSignal('Zurich');
    const options = [
      {
        value: 'ch',
        get label() {
          return label();
        },
      },
    ];
    const view = await mount({ name: 'tz', options });
    act(view.combobox(), 'onInput', { currentTarget: { value: 'zur' } });
    expect(withAttr(view.nodes(), 'role', 'option')).toHaveLength(1);

    setLabel('Bern');
    solid.flush();
    expect(withAttr(view.nodes(), 'role', 'option')).toHaveLength(0);
    view.dispose();
  });

  test('Tab closes without picking; Backspace on an empty query drops the newest chip', async () => {
    const view = await mount({
      name: 'tz',
      options: ZONES,
      multiple: true,
      value: ['Europe/Berlin'],
    });
    act(view.combobox(), 'onKeyDown', keydown('ArrowDown'));
    act(view.combobox(), 'onKeyDown', keydown('ArrowDown'));
    act(view.combobox(), 'onKeyDown', keydown('Tab'));
    expect(posted(view.nodes())).toEqual([['tz', 'Europe/Berlin']]);
    act(view.combobox(), 'onKeyDown', keydown('ArrowDown'));
    act(view.combobox(), 'onKeyDown', keydown('ArrowDown'));
    act(view.combobox(), 'onKeyDown', keydown('Enter'));
    expect(posted(view.nodes())).toEqual([
      ['tz', 'Europe/Berlin'],
      ['tz', 'Europe/Zurich'],
    ]);
    act(view.combobox(), 'onKeyDown', keydown('Escape'));
    act(view.combobox(), 'onKeyDown', keydown('Backspace'));
    expect(posted(view.nodes())).toEqual([['tz', 'Europe/Berlin']]);
    view.dispose();
  });

  test('form.reset restores the value the control was rendered with', async () => {
    const view = await mount({ name: 'tz', options: ZONES, value: 'Europe/Berlin' });
    await Promise.resolve();
    act(view.combobox(), 'onInput', { currentTarget: { value: 'york' } });
    act(view.combobox(), 'onKeyDown', keydown('Enter'));
    expect(posted(view.nodes())).toEqual([['tz', 'America/New_York']]);
    view.form.dispatch('reset', {});
    await new Promise((done) => setTimeout(done, 0));
    solid.flush();
    expect(posted(view.nodes())).toEqual([['tz', 'Europe/Berlin']]);
    view.dispose();
  });

  test('a value given as the form is reset stands, in the field the browser emptied too', async () => {
    const [value, setValue] = solid.createSignal('Europe/Berlin');
    const seen: unknown[] = [];
    const view = await mount({
      name: 'tz',
      options: ZONES,
      get value() {
        return value();
      },
      onChange: (next: unknown) => seen.push(next),
    });
    // The one that had been picked, as after a save.
    act(view.combobox(), 'onInput', { currentTarget: { value: 'zur' } });
    act(view.combobox(), 'onKeyDown', keydown('Enter'));
    seen.length = 0;
    view.form.dispatch('reset', {});
    setValue('Europe/Zurich');
    solid.flush();
    // The browser's part: the field has no default of its own.
    Object.assign(view.field, { value: '' });
    await new Promise((done) => setTimeout(done, 0));
    solid.flush();
    expect([posted(view.nodes()), Reflect.get(view.field, 'value'), seen]).toEqual([
      [['tz', 'Europe/Zurich']],
      'Zürich',
      [],
    ]);
    view.dispose();
  });

  test('what is sent is a native select’s: the picks, and the first ones as what a reset gives back', async () => {
    const view = await mount({
      name: 'tz',
      options: ZONES,
      multiple: true,
      value: ['America/New_York', 'Europe/Berlin'],
    });
    // In the list's order, as the server's select sends them, whatever order they are given in…
    const first = [
      ['tz', 'Europe/Berlin'],
      ['tz', 'America/New_York'],
    ];
    expect(posted(view.nodes())).toEqual(first);
    act(view.combobox(), 'onKeyDown', keydown('Backspace'));
    act(view.combobox(), 'onKeyDown', keydown('Backspace'));
    expect(posted(view.nodes())).toEqual([]);
    // Still there, unselected: the browser has them to give back.
    expect(posted(view.nodes(), 'defaultSelected')).toEqual(first);
    // … or picked in again.
    for (const typed of ['york', 'zur', 'ber']) {
      act(view.combobox(), 'onInput', { currentTarget: { value: typed } });
      act(view.combobox(), 'onKeyDown', keydown('Enter'));
    }
    expect(posted(view.nodes(), 'defaultSelected')).toEqual(first);
    const [berlin = [], york = []] = first;
    expect(posted(view.nodes())).toEqual([berlin, ['tz', 'Europe/Zurich'], york]);
    // One stop for the reader, and that one is the field.
    const { props } = sender(view.nodes());
    expect([props['multiple'], props['tabindex'], props['aria-hidden']]).toEqual([
      true,
      -1,
      'true',
    ]);
    fire(sender(view.nodes()), 'onFocus', {});
    expect(view.focused).toEqual(['combobox']);
    view.dispose();
  });

  test('a reset somebody cancelled touches neither the pick nor the search, and tells nobody', async () => {
    const seen: unknown[] = [];
    // One object for the whole form, as an app holds it: every write makes `value` read again.
    const [state, setState] = solid.createSignal({ zone: 'Europe/Berlin', error: '' });
    const view = await mount({
      name: 'tz',
      options: ZONES,
      get value() {
        return state().zone;
      },
      onChange: (zone: string) => {
        seen.push(zone);
        setState((now) => ({ ...now, zone }));
      },
    });
    await Promise.resolve();
    act(view.combobox(), 'onInput', { currentTarget: { value: 'york' } });
    act(view.combobox(), 'onKeyDown', keydown('Enter'));
    act(view.combobox(), 'onInput', { currentTarget: { value: 'zur' } });
    const drawn = () => [
      posted(view.nodes()),
      view.combobox().props['value'],
      view.combobox().props['aria-expanded'],
    ];
    const searching = [[['tz', 'America/New_York']], 'zur', 'true'];
    expect(drawn()).toEqual(searching);
    seen.length = 0;
    for (const at of ['before', 'after']) {
      const event = { defaultPrevented: at === 'before' };
      view.form.dispatch('reset', event);
      event.defaultPrevented = true;
      solid.flush();
      await new Promise((done) => setTimeout(done, 0));
      solid.flush();
      expect([drawn(), seen]).toEqual([searching, []]);
    }
    // One that goes through, and the same turn clears the form's error.
    view.form.dispatch('reset', {});
    setState((now) => ({ ...now, error: 'gone' }));
    solid.flush();
    await new Promise((done) => setTimeout(done, 0));
    solid.flush();
    expect([drawn(), seen]).toEqual([
      [[['tz', 'Europe/Berlin']], 'Berlin', 'false'],
      ['Europe/Berlin'],
    ]);
    view.dispose();
  });

  test('required and disabled are the sending select’s, however much was typed', async () => {
    const view = await mount({ name: 'tz', options: ZONES, required: true, disabled: true });
    act(view.combobox(), 'onInput', { currentTarget: { value: 'Atlantis' } });
    const { props } = sender(view.nodes());
    expect([props['required'], props['disabled'], posted(view.nodes())]).toEqual([true, true, []]);
    view.dispose();
  });

  test('an open listbox is named by the label that names the field, minting it an id if bare', async () => {
    const view = await mount({ name: 'tz', options: ZONES });
    const label = new FakeElement('label');
    const named = new FakeElement('label', { id: 'tz-label' });
    Object.assign(view.field, { labels: [named, label] });
    const listbox = (): RenderNode => one(withAttr(view.nodes(), 'role', 'listbox'), 'listbox');
    // Closed it is `hidden`, out of the tree: nothing to name, and no id is minted for it.
    expect(listbox().props['aria-labelledby']).toBeUndefined();
    act(view.combobox(), 'onKeyDown', keydown('ArrowDown'));
    const ids = String(listbox().props['aria-labelledby']).split(' ');
    expect(ids[0]).toBe('tz-label');
    expect(ids[1]).toBe(label.getAttribute('id') ?? expect.unreachable('the bare label got no id'));
    view.dispose();
  });

  test('an aria-label names the listbox itself, and no label is touched', async () => {
    const view = await mount({ name: 'tz', options: ZONES, 'aria-label': 'Time zone' });
    const label = new FakeElement('label');
    Object.assign(view.field, { labels: [label] });
    act(view.combobox(), 'onKeyDown', keydown('ArrowDown'));
    const listbox = one(withAttr(view.nodes(), 'role', 'listbox'), 'listbox');
    expect(listbox.props['aria-label']).toBe('Time zone');
    expect(listbox.props['aria-labelledby']).toBeUndefined();
    expect(label.getAttribute('id')).toBeNull();
    view.dispose();
  });

  test('an option is named by its label alone; its description describes it', async () => {
    const options = [{ value: 'utc', label: 'UTC', description: 'Coordinated Universal Time' }];
    const view = await mount({ name: 'tz', options, 'aria-label': 'Zone' });
    act(view.combobox(), 'onKeyDown', keydown('ArrowDown'));
    const option = one(withAttr(view.nodes(), 'role', 'option'), 'option');
    const label = one(withAttr(view.nodes(), 'id', String(option.props['aria-labelledby'])), 'l');
    const description = one(
      withAttr(view.nodes(), 'id', String(option.props['aria-describedby'])),
      'description',
    );
    expect(label.props['children']).toBe('UTC');
    expect(description.props['children']).toBe('Coordinated Universal Time');
    view.dispose();
  });

  /** ZONES again, every `group` read counted: each pass over the options reads it per option. */
  const counted = () => {
    const reads = { group: 0 };
    const options = ZONES.map((zone) => {
      const { group, ...rest } = zone;
      return Object.defineProperty({ ...rest }, 'group', {
        enumerable: true,
        get: () => {
          reads.group += 1;
          return group;
        },
      }) as SearchableOption;
    });
    return { options, reads };
  };

  test('keystrokes reuse the reactive option snapshot for ranking', async () => {
    const { options, reads } = counted();
    const view = await mount({ name: 'tz', options });
    expect(reads.group).toBeGreaterThan(0);

    reads.group = 0;
    act(view.combobox(), 'onInput', { currentTarget: { value: 'zur' } });
    view.nodes();
    expect(reads.group).toBe(0);

    reads.group = 0;
    act(view.combobox(), 'onKeyDown', keydown('ArrowDown'));
    view.nodes();
    expect(reads.group).toBe(0);
    view.dispose();
  });
});
