// The rules `mountOver` carries a visitor's work by, over a form-shaped fake: which copy of a field
// is the same field, what counts as changed, what is never carried, and what the island hears. The
// browser half — a real click replayed, a caret, an IME — is `island-mount-state.e2e.test.ts`.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ISLAND_EDITED_PROPERTY, mountOver } from './island-mount';
import { FakeControl, type FakePage } from './island-mount-fixture';

let page: FakePage;
let frames: (() => void)[];
const realFrame = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');

beforeEach(() => {
  page = { activeElement: null };
  frames = [];
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (step: () => void) => frames.push(step),
  });
});
afterEach(() => {
  if (realFrame === undefined) Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
  else Object.defineProperty(globalThis, 'requestAnimationFrame', realFrame);
});

type Init = ConstructorParameters<typeof FakeControl>[2];
const node = (tag: string, init?: Init, ...children: FakeControl[]): FakeControl =>
  new FakeControl(page, tag, init, children);
const input = (init: Init = {}): FakeControl =>
  node('INPUT', { type: 'text', defaultValue: '', ...init });
const select = (name: string, values: readonly string[], chosen?: string): FakeControl => {
  const field = node(
    'SELECT',
    { type: 'select-one', name },
    ...values.map((value) =>
      node('OPTION', { defaultValue: value, defaultChecked: value === chosen }),
    ),
  );
  for (const option of field.childNodes) option.selected = option.value === chosen;
  return field;
};
/** A person's hand on `field`: the browser's trusted event, which the boot runtime notes. */
const touch = (field: FakeControl): FakeControl => {
  field[ISLAND_EDITED_PROPERTY] = 1;
  return field;
};
const typeInto = (field: FakeControl, text: string): void => {
  touch(field).value = text;
};
const pick = (field: FakeControl, value: string): void => {
  touch(field);
  for (const option of field.childNodes) option.selected = option.value === value;
};
const picked = (field: FakeControl): unknown[] =>
  field.childNodes.filter((option) => option.selected).map((option) => option.value);

/** Mounts `live` over `shell`; `settle` runs the frame after it. */
const mount = (shell: readonly FakeControl[], live: readonly FakeControl[]) => {
  const root = node('DIV', {}, ...shell);
  return {
    root,
    mount: (): void => {
      mountOver(root as unknown as HTMLElement, () => {
        for (const child of live) root.appendChild(child);
        return () => undefined;
      });
    },
    settle: (): void => {
      for (const frame of frames.splice(0)) frame();
    },
  };
};

describe('a field the visitor changed', () => {
  test('its text goes into the copy with its name, which hears `input`, then `change`', () => {
    const [was, is] = [input({ name: 'city' }), input({ name: 'city' })];
    typeInto(was, 'Atl');
    mount([was], [is]).mount();
    expect(is.value).toBe('Atl');
    expect(is.heard).toEqual(['input', 'change']);
    // Nothing waits for a frame when nothing needs one.
    expect(frames).toEqual([]);
  });

  test('still focused, `change` waits for the visitor to leave, and an edit since is theirs', () => {
    for (const editedSince of [false, true]) {
      const [was, is, next] = [input({ name: 'city' }), input({ name: 'city' }), input()];
      const view = mount([was], [is, next]);
      typeInto(was, 'Atl');
      was.focus();
      was.setSelectionRange(1, 2);
      view.mount();
      expect(page.activeElement).toBe(is);
      expect([is.selectionStart, is.selectionEnd]).toEqual([1, 2]);
      expect(is.heard).toEqual(['input']);
      if (editedSince) is.value = 'Atlas';
      next.focus();
      expect(is.heard).toEqual(editedSince ? ['input'] : ['input', 'change']);
    }
  });

  test('a pick goes in only while the island still offers it', () => {
    for (const [offered, expected] of [
      [['free', 'pro'], ['pro']],
      [['free', 'team'], ['free']],
    ] as const) {
      const was = select('plan', ['free', 'pro'], 'free');
      const is = select('plan', offered, 'free');
      pick(was, 'pro');
      mount([was], [is]).mount();
      expect(picked(is)).toEqual([...expected]);
      expect(is.heard).toEqual(expected[0] === 'pro' ? ['input', 'change'] : []);
    }
  });

  test('a copy the island drew already saying it hears nothing', () => {
    const [was, is] = [input({ name: 'q' }), input({ name: 'q', defaultValue: 'db' })];
    typeInto(was, 'db');
    mount([was], [is]).mount();
    expect(is.heard).toEqual([]);
  });

  test('a field the island drew disabled is left as it drew it', () => {
    const [was, is] = [input({ name: 'q' }), input({ name: 'q', disabled: true })];
    typeInto(was, 'db');
    mount([was], [is]).mount();
    expect(is.value).toBe('');
  });
});

describe('what is never carried', () => {
  // Back onto a `no-store` page: the browser puts an old pick into the server's fresh field, and
  // says nothing. An island that saves on `change` then wrote it over a colleague's.
  test('a value nobody was heard to enter: the island’s own stands, and nothing is heard', () => {
    const box = (init: Init = {}): FakeControl =>
      input({ type: 'checkbox', name: 'done', ...init });
    const was = [input({ name: 'q' }), select('status', ['open', 'closed'], 'open'), box()];
    const is = [input({ name: 'q' }), select('status', ['open', 'closed'], 'open'), box()];
    const [text, status, done] = was as [FakeControl, FakeControl, FakeControl];
    text.value = 'restored';
    for (const option of status.childNodes) option.selected = option.value === 'closed';
    done.checked = true;
    const view = mount(was, is);
    view.mount();
    view.settle();
    expect([is[0]?.value, picked(is[1] as FakeControl), is[2]?.checked]).toEqual([
      '',
      ['open'],
      false,
    ]);
    expect(is.flatMap((field) => field.heard)).toEqual([]);
  });

  test('a field nobody touched: the island’s newer value stands', () => {
    const was = [input({ name: 'qty', defaultValue: '1' }), select('plan', ['a', 'b'], 'a')];
    const is = [input({ name: 'qty', defaultValue: '2' }), select('plan', ['a', 'b'], 'b')];
    mount(was, is).mount();
    expect([is[0]?.value, picked(is[1] as FakeControl)]).toEqual(['2', ['b']]);
    expect(is.flatMap((field) => field.heard)).toEqual([]);
  });

  test('a password, a hidden value and a file, from or into', () => {
    for (const type of ['password', 'hidden', 'file']) {
      const secret = input({ name: 'x', type });
      const drawn = input({ name: 'x', type });
      typeInto(secret, 'typed');
      mount([secret], [drawn]).mount();
      expect([type, drawn.value]).toEqual([type, '']);

      const text = input({ name: 'x' });
      const became = input({ name: 'x', type });
      typeInto(text, 'typed');
      mount([text], [became]).mount();
      expect([type, became.value]).toEqual([type, '']);
    }
  });
});

describe('which field is the same one', () => {
  const row = (label: string, field: FakeControl): FakeControl => node('P', { text: label }, field);

  test('an id wins over place', () => {
    const was = [input({ id: 'a' }), input({ id: 'b' })];
    const is = [input({ id: 'b' }), input({ id: 'a' }), input()];
    typeInto(was[1] as FakeControl, 'B');
    mount(was, is).mount();
    expect(is.map((field) => field.value)).toEqual(['B', '', '']);
  });

  test('a minted id is no identity: the name finds it', () => {
    const [was, is] = [input({ id: 'field-1', name: 'q' }), input({ id: 'field-x-9', name: 'q' })];
    typeInto(was, 'db');
    mount([was], [is]).mount();
    expect(is.value).toBe('db');
  });

  test('a repeated name goes by place, and only while the section reads the same', () => {
    const list = (...names: string[]) =>
      node('DIV', {}, ...names.map((name) => row(name, input({ name: 'qty' }))));
    const values = (root: FakeControl): unknown[] =>
      root.querySelectorAll('*').flatMap((at) => (at.tagName === 'INPUT' ? [at.value] : []));
    for (const [names, expected] of [
      [
        ['Ada', 'Bob'],
        ['', '4'],
      ],
      [
        ['Bob', 'Cy'],
        ['', ''],
      ],
      [
        ['Ada', 'Bob', 'Cy'],
        ['', '', ''],
      ],
    ] as const) {
      const was = list('Ada', 'Bob');
      const is = list(...names);
      typeInto(was.childNodes[1]?.childNodes[0] as FakeControl, '4');
      mount([was], [is]).mount();
      expect(values(is)).toEqual([...expected]);
    }
  });

  test('a field with no name needs the same text around it', () => {
    for (const [label, expected] of [
      ['City', 'Atl'],
      ['Street', ''],
    ] as const) {
      const [was, is] = [input(), input()];
      typeInto(was, 'Atl');
      mount([row('City', was)], [row(label, is)]).mount();
      expect([label, is.value]).toEqual([label, expected]);
    }
  });
});

describe('what a click toggles waits for the frame after the replay', () => {
  const box = (init: Init = {}): FakeControl => input({ type: 'checkbox', name: 'terms', ...init });

  test('a tick is one click, and none at all once the replay has made it', () => {
    for (const replayed of [false, true]) {
      const [was, is] = [box(), box()];
      const view = mount([was], [is]);
      touch(was).checked = true;
      view.mount();
      expect(is.checked).toBe(false);
      if (replayed) is.checked = true;
      view.settle();
      expect(is.checked).toBe(true);
      expect(is.heard).toEqual(replayed ? [] : ['click']);
    }
  });

  test('a radio is carried by the one that took the tick', () => {
    const radio = (value: string, defaultChecked = false): FakeControl =>
      input({ type: 'radio', name: 'size', defaultValue: value, defaultChecked });
    const was = [radio('s', true), radio('m')];
    const is = [radio('s', true), radio('m')];
    (was[0] as FakeControl).checked = false;
    touch(was[1] as FakeControl).checked = true;
    const view = mount(was, is);
    view.mount();
    view.settle();
    expect(is.map((field) => field.heard)).toEqual([[], ['click']]);
  });

  test('a popover opens from its button, and focus goes back to where it was inside', () => {
    const menu = (id: string) => {
      const link = node('A', { text: 'Two' });
      const button = node('BUTTON', { type: 'button', id: `${id}-trigger`, opens: id });
      return { link, button, panel: node('DIV', { popover: 'auto', id }, link) };
    };
    const [was, is] = [menu('m1'), menu('m2')];
    const view = mount([was.button, was.panel], [is.button, is.panel]);
    was.panel.popoverOpen = true;
    was.link.focus();
    view.mount();
    // The button first: Escape hands focus back to whatever held it when the popover opened.
    expect(page.activeElement).toBe(is.button);
    view.settle();
    expect(is.panel.heard).toEqual(['shown by m2-trigger']);
    expect(page.activeElement).toBe(is.link);
  });

  test('a details opens only around the field the visitor is in', () => {
    const fold = (name: string, open = false) => {
      const field = input({ name });
      return { field, fold: node('DETAILS', { open, text: name }, field) };
    };
    const was = [fold('why', true), fold('how', true)];
    const is = [fold('why'), fold('how')];
    const view = mount(
      was.map((at) => at.fold),
      is.map((at) => at.fold),
    );
    was[0]?.field.focus();
    view.mount();
    view.settle();
    // `how` was open too, and nothing says a visitor opened it: the island's own state stands.
    expect(is.map((at) => at.fold.open)).toEqual([true, false]);
    expect(page.activeElement).toBe(is[0]?.field as FakeControl);
  });

  test('a scroller goes back to where it was read to', () => {
    const [was, is] = [node('DIV', { text: 'Long' }), node('DIV', { text: 'Long' })];
    const view = mount([was], [is]);
    was.scrollTo({ top: 240, left: 8 });
    view.mount();
    view.settle();
    expect([is.scrollTop, is.scrollLeft]).toEqual([240, 8]);
  });
});

test('a draw that throws gets the server’s fields back with their values, and focus with them', () => {
  const field = input({ name: 'city' });
  const root = node('DIV', {}, field);
  typeInto(field, 'Atl');
  field.focus();
  const broken = new TypeError('render threw');
  expect(() =>
    mountOver(root as unknown as HTMLElement, () => {
      throw broken;
    }),
  ).toThrow(broken);
  expect(root.childNodes).toEqual([field]);
  expect([field.value, field.heard]).toEqual(['Atl', []]);
  expect(page.activeElement).toBe(field);
});

test('an untouched shell is walked once: no field is matched against the others', () => {
  const shell = Array.from({ length: 50 }, (_, at) => input({ name: `f${String(at)}` }));
  const root = node('DIV', {}, ...shell);
  let walks = 0;
  const walk = root.querySelectorAll.bind(root);
  root.querySelectorAll = (selector) => {
    walks += 1;
    return walk(selector);
  };
  mountOver(root as unknown as HTMLElement, () => () => undefined);
  expect(walks).toBe(1);
  expect(frames).toEqual([]);
});
