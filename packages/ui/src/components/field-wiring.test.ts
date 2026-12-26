// What each control hands `field-state.ts` and `focus-kept.ts`, under real Solid with its refs
// attached: a changed prop reaches THIS element, an unchanged one is not written over an entry, a
// form reset reaches what is drawn beside the field, and a day, a page or a chip that left names
// who takes the focus. As compiled islands: `packages/cli/src/island-ui-form-fields.test.ts`.

import '../theme/ambient';
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  attachRef,
  byTag,
  fire,
  nodesOf,
  one,
  type RenderNode,
  withAttr,
} from '@ultimat3/core/render-nodes';
import { browserSolid, runtimeOf, type Solid } from '../browser-fake-fixture';
import { FakeElement } from '../fake-dom-fixture';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';
import { BulkBar } from './BulkBar';
import { Calendar } from './Calendar';
import { Checkbox } from './Checkbox';
import { Combobox } from './Combobox';
import { DataTable } from './DataTable';
import { DatePicker } from './DatePicker';
import { DateRangePicker } from './DateRangePicker';
import { Field, type FieldControl } from './Field';
import { Input } from './Input';
import { Pagination } from './Pagination';
import { Radio } from './Radio';
import { SearchableSelect } from './SearchableSelect';
import { Select } from './Select';
import { Slider } from './Slider';
import { Switch } from './Switch';
import { Textarea } from './Textarea';
import { TimeRangePicker } from './TimeRangePicker';

let solid: Solid;
beforeAll(async () => {
  solid = await browserSolid('development');
});
const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  clearSolidRuntime();
});

/** An element that is what a test says it is: a value, a tick, a form, who has the focus. */
const element = (extra: Record<string, unknown> = {}) =>
  Object.assign(new FakeElement('input'), { value: '', checked: false, form: null }, extra);

/** `component` drawn once, `attach` run on its nodes before the first effect, as Solid does. */
const draw = (
  component: (props: never) => unknown,
  props: object,
  attach: (nodes: readonly RenderNode[]) => void = () => {},
) => {
  /** Each signal's reader, in the order the component makes them: what it draws from. */
  const signals: (() => unknown)[] = [];
  const runtime = runtimeOf(solid);
  setSolidRuntime({
    ...runtime,
    createSignal: (value, options) => {
      const pair = runtime.createSignal(value, options);
      signals.push(pair[0]);
      return pair;
    },
  });
  let output: unknown;
  let owner: ReturnType<Solid['getOwner']> = null;
  solid.createRoot((dispose) => {
    disposers.push(dispose);
    owner = solid.getOwner();
    output = component(props as never);
    attach(nodesOf(output));
  });
  solid.flush();
  return { nodes: (): RenderNode[] => solid.runWithOwner(owner, () => nodesOf(output)), signals };
};
const act = (change: () => void): void => {
  change();
  solid.flush();
};
/** A form reset as a browser runs it: the event, then its own part unless cancelled, then a task. */
const reset = async (form: FakeElement, browser?: () => void): Promise<void> => {
  const event = { defaultPrevented: false };
  act(() => form.dispatch('reset', event));
  // A listener that comes after the component's.
  if (browser === undefined) event.defaultPrevented = true;
  browser?.();
  await new Promise((done) => setTimeout(done, 0));
  solid.flush();
};

describe('a changed prop is written into the element, an entry is left alone', () => {
  const written: readonly (readonly [string, (props: never) => unknown, object])[] = [
    ['Input', Input, {}],
    ['Textarea', Textarea, {}],
    ['DatePicker', DatePicker, { name: 'd' }],
  ];
  test.each(written)('%s', (_name, component, props) => {
    const [value, setValue] = solid.createSignal('2026-01-30');
    const [bad, setBad] = solid.createSignal(false);
    const el = element();
    const live = {
      ...props,
      get value() {
        return value();
      },
      get 'aria-invalid'() {
        return bad();
      },
    };
    draw(component, live, (nodes) =>
      attachRef(one([...byTag(nodes, 'input'), ...byTag(nodes, 'textarea')], 'control'), el),
    );
    el.value = '2026-02-01';
    act(() => setBad(true));
    expect(el.value).toBe('2026-02-01');
    act(() => setValue('2026-06-15'));
    expect(el.value).toBe('2026-06-15');
  });

  test.each([
    ['Checkbox', Checkbox],
    ['Switch', Switch],
  ] as const)('%s', (_name, component) => {
    const [checked, setChecked] = solid.createSignal(false);
    const el = element();
    const live = {
      label: 'L',
      get checked() {
        return checked();
      },
    };
    draw(component, live, (nodes) => attachRef(one(byTag(nodes, 'input'), 'input'), el));
    act(() => setChecked(true));
    expect(el.checked).toBe(true);
  });

  test('the "all matching" box of a bulk bar', () => {
    const [all, setAll] = solid.createSignal(false);
    const [matching, setMatching] = solid.createSignal({ name: 'all', filter: 'q', count: 240 });
    const el = element();
    const live = {
      get matching() {
        return matching();
      },
      get allMatching() {
        return all();
      },
    };
    draw(BulkBar, live, (nodes) => attachRef(one(byTag(nodes, 'input'), 'input'), el));
    act(() => setAll(true));
    expect(el.checked).toBe(true);
    act(() => setAll(false));
    // The reader's own tick, past a new count. Under another filter: `island-ui-selection-mode`.
    el.checked = true;
    act(() => setMatching({ name: 'all', filter: 'q', count: 12 }));
    expect(el.checked).toBe(true);
  });

  test('each end of a custom time window', () => {
    const [from, setFrom] = solid.createSignal('2026-01-01T00:00');
    const ends = [element(), element({ value: 'typed' })];
    const range = {
      presets: [],
      hidden: [],
      names: { preset: 'p', from: 'from', to: 'to' },
      timeZone: 'UTC',
      get local() {
        return { from: from(), to: '2026-01-02T00:00' };
      },
    };
    draw(TimeRangePicker, { label: 'L', timeZone: 'UTC', range }, (nodes) =>
      byTag(nodes, 'input').forEach((node, index) => {
        attachRef(node, ends[index]);
      }),
    );
    act(() => setFrom('2026-03-01T10:00'));
    expect(ends.map((end) => end.value)).toEqual(['2026-03-01T10:00', 'typed']);
  });
});

test('a Field hands its control one object, live: the same one before and after an error', () => {
  const [error, setError] = solid.createSignal<string | undefined>(undefined);
  const given: FieldControl[] = [];
  const live = {
    label: 'Title',
    required: true,
    children: (control: FieldControl) => {
      given.push(control);
      return null;
    },
    get error() {
      return error();
    },
  };
  draw(Field, live);
  const [control] = given;
  expect([control?.required, control?.['aria-invalid']]).toEqual([true, false]);
  expect(control?.['aria-describedby']).toBeUndefined();
  act(() => setError('too long'));
  // Asked for once: a second object, however live, would be a second control.
  expect(given).toHaveLength(1);
  expect(control?.['aria-invalid']).toBe(true);
  expect(control?.['aria-describedby']).toBe(`${String(control?.id)}-error`);
});

/** A control that counts how often it is asked what was picked. */
const picking = (value: string, form: FakeElement | null = null) => {
  const asked = { times: 0 };
  const el = element({ form });
  Object.defineProperty(el, 'value', {
    get: () => {
      asked.times += 1;
      return value;
    },
  });
  return { el, asked };
};
const resets = (form: FakeElement): number => form.listeners.get('reset')?.size ?? 0;

describe('a pick is heard from the element itself, and its form is asked once', () => {
  const OPTIONS = ['a', 'b'].map((value) => ({ value, label: value }));

  test('Select', () => {
    const form = new FakeElement('form');
    const { el, asked } = picking('b', form);
    draw(Select, { options: OPTIONS, value: 'a', placeholder: 'Pick' }, (all) =>
      attachRef(one(byTag(all, 'select'), 'select'), el),
    );
    act(() => el.dispatch('change', {}));
    expect([asked.times, resets(form)]).toEqual([1, 1]);
  });

  test('Radio, whose fieldset answers which form it is in', () => {
    const form = new FakeElement('form');
    const { el, asked } = picking('b');
    draw(Radio, { legend: 'L', name: 'r', options: OPTIONS, value: 'a' }, (all) => {
      attachRef(one(byTag(all, 'fieldset'), 'fieldset'), element({ form }));
      attachRef(byTag(all, 'input')[1] ?? expect.unreachable('two radios'), el);
    });
    act(() => el.dispatch('change', {}));
    expect([asked.times, resets(form)]).toEqual([1, 1]);
  });
});

describe('what is drawn beside a field follows it', () => {
  test('a slider: a given value moves the thumb, a new bound alone does not', async () => {
    const form = new FakeElement('form');
    const el = element({ form, value: '10' });
    const [value, setValue] = solid.createSignal(10);
    const [max, setMax] = solid.createSignal(100);
    const live = {
      name: 's',
      label: 'L',
      get value() {
        return value();
      },
      get max() {
        return max();
      },
    };
    const { signals } = draw(Slider, live, (all) =>
      attachRef(one(byTag(all, 'input'), 'input'), el),
    );
    const [says] = signals;
    act(() => setValue(70));
    expect(el.value).toBe('70');
    el.value = '40';
    act(() => setMax(50));
    expect([el.value, says?.(), resets(form)]).toEqual(['40', 40, 1]);
    // Cancelled: the thumb stayed, and so does the number beside it.
    await reset(form);
    expect([el.value, says?.()]).toEqual(['40', 40]);
    // The browser puts 10 back itself, inside the bounds of now.
    act(() => setMax(5));
    await reset(form, () => {
      el.value = '5';
    });
    expect([el.value, says?.()]).toEqual(['5', 5]);
  });

  test('a combobox: a reset gives its first text back, one cancelled leaves what was typed', async () => {
    const form = new FakeElement('form');
    const { nodes, signals } = draw(Combobox, { options: [], value: 'Bern' }, (all) =>
      attachRef(one(byTag(all, 'input'), 'input'), element({ form })),
    );
    // Its signals, in order: mounted, open, active, text.
    const text = signals[3];
    const field = one(byTag(nodes(), 'input'), 'input');
    act(() => fire(field, 'onInput', { currentTarget: { value: 'Oslo' } }));
    await reset(form);
    expect(text?.()).toBe('Oslo');
    await reset(form, () => {});
    expect(text?.()).toBe('Bern');
  });

  test('a date picker’s calendar has the day its field holds after a reset', async () => {
    const form = new FakeElement('form');
    const el = element({ form, value: '2026-01-30' });
    const { nodes, signals } = draw(DatePicker, { name: 'd', value: '2026-01-30' }, (all) =>
      attachRef(one(byTag(all, 'input'), 'input'), el),
    );
    // Its signals, in order: enhanced, open, current.
    const day = signals[2];
    el.value = '2026-03-04';
    act(() => fire(one(byTag(nodes(), 'input'), 'input'), 'onChange', { currentTarget: el }));
    await reset(form);
    expect(day?.()).toBe('2026-03-04');
    await reset(form, () => {
      el.value = '2026-01-30';
    });
    expect(day?.()).toBe('2026-01-30');
  });

  test('a range picker’s calendar: one end given, the other typed, then a reset', async () => {
    const form = new FakeElement('form');
    const ends = [element({ form, value: '2026-01-01' }), element()];
    const seen: unknown[] = [];
    const [from, setFrom] = solid.createSignal('2026-01-01');
    const live = {
      legend: 'L',
      fromName: 'f',
      toName: 't',
      onChange: (range: unknown) => seen.push(range),
      get from() {
        return from();
      },
    };
    const { nodes, signals } = draw(DateRangePicker, live, (all) =>
      byTag(all, 'input').forEach((node, index) => {
        attachRef(node, ends[index]);
      }),
    );
    const typeTo = (value: string): void => {
      const to = byTag(nodes(), 'input')[1] as RenderNode;
      act(() => fire(to, 'onChange', { currentTarget: Object.assign(ends[1] ?? {}, { value }) }));
    };
    typeTo('2026-01-20');
    act(() => setFrom('2026-01-05'));
    // Its signals, in order: enhanced, open, the range drawn: the end typed is still in it.
    expect(signals[2]?.()).toEqual({ from: '2026-01-05', to: '2026-01-20' });
    expect(ends.map((end) => end.value)).toEqual(['2026-01-05', '2026-01-20']);
    await reset(form, () => {
      Object.assign(ends[0] ?? {}, { value: '2026-01-01' });
      Object.assign(ends[1] ?? {}, { value: '' });
    });
    expect(signals[2]?.()).toEqual({ from: '2026-01-01', to: undefined });
    typeTo('2026-01-21');
    expect(seen).toEqual([
      { from: '2026-01-01', to: '2026-01-20' },
      { from: '2026-01-01', to: '2026-01-21' },
    ]);
  });
});

describe('who takes the focus when its holder left', () => {
  /** A root holding `held`, which is gone by the time the update is drawn. */
  const losing = (extra: Record<string, unknown>, find: Record<string, unknown>) => {
    const lost = { isConnected: false, dataset: {} };
    return Object.assign(new FakeElement('div'), extra, {
      ownerDocument: { activeElement: lost },
      contains: (node: unknown) => node === lost,
      querySelector: (selector: string) =>
        Object.hasOwn(find, selector) ? find[selector] : expect.unreachable(selector),
      querySelectorAll: (selector: string) => [find[selector] ?? []].flat(),
    });
  };
  const target = (extra: Record<string, unknown> = {}) => {
    const hit = { count: 0, focus: () => (hit.count += 1), closest: () => null, ...extra };
    return hit;
  };
  const ENABLED = 'a[href], button:not(:disabled)';

  test('a calendar: the day moved to, and the tab stop when that one cannot be picked', () => {
    const day = target({ dataset: { date: '2026-02-01' }, matches: () => true });
    const stop = target();
    const find: Record<string, unknown> = { button: [day], 'button[tabindex="0"]': stop };
    const month = target();
    const table = losing({ parentElement: { querySelector: () => month } }, find);
    const [from, setFrom] = solid.createSignal('2026-01-01');
    const [value, setValue] = solid.createSignal('2026-01-31');
    const live = {
      onSelect: () => {},
      get min() {
        return from();
      },
      get value() {
        return value();
      },
    };
    const { nodes } = draw(Calendar, live, (all) =>
      attachRef(one(byTag(all, 'table'), 'table'), table),
    );
    act(() =>
      fire(one(byTag(nodes(), 'table'), 'table'), 'onKeyDown', {
        key: 'ArrowRight',
        shiftKey: false,
        target: { dataset: { date: '2026-01-31' } },
        preventDefault: () => {},
      }),
    );
    expect([day.count, stop.count]).toEqual([1, 0]);
    Object.assign(day, { matches: () => false });
    act(() => setFrom('2026-01-02'));
    expect([day.count, stop.count]).toEqual([1, 1]);
    // The month of a value given from outside is drawn, so its days are other buttons.
    act(() => setValue('2026-06-15'));
    expect([day.count, stop.count]).toEqual([1, 2]);
    // No day at all can be picked: the month buttons can.
    find['button[tabindex="0"]'] = null;
    act(() => setFrom('2027-01-01'));
    expect(month.count).toBe(1);
  });

  test('a pager: the control still usable', () => {
    const next = target();
    const [prev, setPrev] = solid.createSignal<string | undefined>('p');
    const live = {
      nextCursor: 'n',
      onCursor: () => {},
      get prevCursor() {
        return prev();
      },
    };
    draw(Pagination, live, (all) =>
      attachRef(one(byTag(all, 'nav'), 'nav'), losing({}, { [ENABLED]: next })),
    );
    act(() => setPrev(undefined));
    expect(next.count).toBe(1);
  });

  test('a table whose pager went: its scroll region; one that failed: the way out of the error', () => {
    const region = target();
    const retry = target();
    const find: Record<string, unknown> = { section: region, [ENABLED]: retry };
    const [next, setNext] = solid.createSignal<string | undefined>('n');
    const [error, setError] = solid.createSignal<unknown>(undefined);
    const live = {
      caption: 'Rows',
      columns: [],
      rows: [{ id: 'r' }],
      rowKey: (row: { id: string }) => row.id,
      onCursor: () => {},
      get nextCursor() {
        return next();
      },
      get error() {
        return error();
      },
    };
    draw(DataTable, live, (all) =>
      attachRef(one(withAttr(all, 'data-narrow', 'cards'), 'wrap'), losing({}, find)),
    );
    act(() => setNext(undefined));
    expect(region.count).toBe(1);
    find['section'] = null;
    act(() => setError({ code: 'X_TEST', cause: 'the query failed', fix: 'retry' }));
    expect(retry.count).toBe(1);
  });

  test('a searchable select: its field, once the last chip is off', async () => {
    const [value, setValue] = solid.createSignal<readonly string[]>(['a']);
    const live = {
      name: 't',
      multiple: true,
      options: [{ value: 'a', label: 'A' }],
      get value() {
        return value();
      },
    };
    const { nodes } = draw(SearchableSelect, live, (all) =>
      attachRef(one(withAttr(all, 'data-mounted', 'false'), 'root'), losing({}, {})),
    );
    // The field replaces the server's select one microtask after the mount.
    await Promise.resolve();
    solid.flush();
    const field = target({ setCustomValidity: () => {} });
    attachRef(one(withAttr(nodes(), 'role', 'combobox'), 'combobox'), field);
    act(() => setValue([]));
    expect(field.count).toBe(1);
  });
});
