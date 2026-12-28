// What a form control of `@ultimat3/ui` does with its `value` or `checked` in a REAL island: a
// changed one is written, one that goes away empties the control, what a person entered stands
// between the two, and the first one stays the DEFAULT, which is what a form reset gives back.
// Also without a registered runtime, where a plain control has always worked. What changes beside a
// control is `island-ui-form-fields.test.ts`'s; a real reset, `ui-form-fields.e2e.test.ts`'s.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { MountedIsland } from '@ultimat3/testing';
import { mountIsland } from '@ultimat3/testing';
import { buildIslands } from './island-bundle';
import type { FixtureApp } from './templates/island-fixture';
import { fixtureAppRoot } from './templates/island-fixture';

/** A control, and what it shows in turn: drawn, entered over, given another, given nothing. */
interface Case {
  readonly jsx: string;
  readonly selector: string;
  readonly first: string | boolean;
  /** What a person enters after `first`, after `given` and after nothing is given. */
  readonly entered: readonly [string | boolean, string | boolean, string | boolean];
  readonly given: string | boolean;
  /** Shown once the prop is gone. */
  readonly none: string | boolean;
  readonly again: string | boolean;
  /** Draws without a registered runtime: it reads no context and holds nothing of its own. */
  readonly plain?: true;
}

const OPTIONS = `[{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }]`;
const entering = (value: string) => [value, value, value] as const;
/** No `checked` is an unticked one, which `false` already said: a tick over it is not taken off. */
const tick = {
  first: true,
  entered: [false, true, false],
  given: false,
  none: true,
  again: true,
} as const;
const text = { first: 'a', entered: entering('b'), given: 'c', none: '', again: 'c' } as const;
const day = {
  first: '2026-01-30',
  entered: entering('2026-02-01'),
  given: '2026-06-15',
  none: '',
  again: '2026-06-15',
} as const;

const CASES: Readonly<Record<string, Case>> = {
  Input: { jsx: '<UI.Input value={value()} />', selector: 'input', ...text, plain: true },
  Textarea: {
    jsx: '<UI.Textarea value={value()} />',
    selector: 'textarea',
    ...text,
    // Data, not markup: no parser runs here, so an opening line break is the value's own.
    first: '\na',
    plain: true,
  },
  Checkbox: {
    jsx: '<UI.Checkbox label="L" checked={value()} />',
    selector: 'input',
    ...tick,
    plain: true,
  },
  Switch: {
    jsx: '<UI.Switch label="L" checked={value()} />',
    selector: 'input',
    ...tick,
    plain: true,
  },
  Select: {
    jsx: `<UI.Select value={value()} placeholder="Pick" onChange={() => {}} options={${OPTIONS}} />`,
    selector: 'select',
    ...text,
  },
  Combobox: {
    jsx: `<UI.Combobox value={value()} options={${OPTIONS}} />`,
    selector: 'input',
    ...text,
  },
  Slider: {
    jsx: '<UI.Slider name="s" label="L" value={value() === undefined ? undefined : Number(value())} />',
    selector: 'input',
    ...{ first: '10', entered: entering('40'), given: '70', none: '0', again: '70' },
  },
  DatePicker: { jsx: '<UI.DatePicker name="d" value={value()} />', selector: 'input', ...day },
  DateRangePicker: {
    jsx: '<UI.DateRangePicker legend="L" fromName="f" toName="t" from={value()} />',
    selector: 'input[name="f"]',
    ...day,
  },
};

const NAMES =
  'createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup, runWithOwner, untrack, useContext';
const island = (
  names: readonly string[],
  registered: boolean,
): string => `import { ${NAMES} } from 'solid-js';
import { render } from '@solidjs/web';
import * as UI from '@ultimat3/ui';

const FIRST = ${JSON.stringify(Object.fromEntries(names.map((name) => [name, CASES[name]?.first])))};
export function mount(el: HTMLElement): () => void {
  ${registered ? `UI.setSolidRuntime({ ${NAMES} });` : ''}
  const setters = {};
  Object.assign(globalThis, { __state: setters });
  const [value, setValue] = [(name) => signals[name][0](), (name, next) => signals[name][1](next)];
  const signals = Object.fromEntries(Object.entries(FIRST).map(([name, first]) => [name, createSignal(first)]));
  Object.assign(setters, { set: setValue });
  return render(() => <>${names
    .map(
      (name) =>
        `<div data-case="${name}">${CASES[name]?.jsx.replaceAll('value()', `value('${name}')`)}</div>`,
    )
    .join('\n')}</>, el);
}
`;

const FILES = {
  registered: 'apps/web/site/field-state.island.tsx',
  plain: 'apps/web/site/field-plain.island.tsx',
} as const;
const names = {
  registered: Object.keys(CASES),
  plain: Object.keys(CASES).filter((name) => CASES[name]?.plain),
};

let app: FixtureApp | undefined;
beforeAll(async () => {
  app = await fixtureAppRoot('ui-field-state', [
    { path: FILES.registered, contents: island(names.registered, true) },
    { path: FILES.plain, contents: island(names.plain, false) },
  ]);
}, 30_000);
afterAll(() => {
  app?.[Symbol.dispose]();
});

// The generated app is shared, but its DOM and global setters belong to one test at a time.
const withMount = async (file: string, probe: (mounted: MountedIsland) => void): Promise<void> => {
  const mounted = await mountIsland({
    build: buildIslands,
    root: app?.path ?? expect.unreachable('no app'),
    file,
    globals: { __state: undefined },
  });
  try {
    probe(mounted);
  } finally {
    mounted[Symbol.dispose]();
  }
};

const MOUNT_TIMEOUT_MS = 60_000;

interface Setters {
  set(name: string, next: string | boolean | undefined): void;
}
const setters = (): Setters => Reflect.get(globalThis, '__state') as Setters;

/** One control's life, as `[shown, default]` after each step. */
const lifeOf = (mounted: MountedIsland, name: string): unknown => {
  const spec = CASES[name] ?? expect.unreachable(name);
  const node =
    mounted.find(`[data-case="${name}"] ${spec.selector}`) ?? expect.unreachable(`no ${name}`);
  const { set } = setters();
  const ticks = typeof spec.first === 'boolean';
  const chosen = (): string | undefined =>
    mounted
      .all(`[data-case="${name}"] option`)
      .find((option) => option.defaultSelected)
      ?.getAttribute('value') ?? undefined;
  const read = (): readonly unknown[] =>
    ticks
      ? [node.checked, node.defaultChecked]
      : [node.value, spec.selector === 'select' ? chosen() : node.defaultValue];
  const enter = (what: string | boolean): readonly unknown[] => {
    if (typeof what === 'boolean') node.checked = what;
    else node.value = what;
    // A plain control given no listener has nothing to hear this with.
    if (spec.plain !== true) {
      mounted.fire(node, 'input');
      mounted.fire(node, 'change');
    }
    return read();
  };
  const give = (next: string | boolean | undefined): readonly unknown[] => {
    set(name, next);
    mounted.flush();
    return read();
  };
  return {
    drawn: read(),
    entered: enter(spec.entered[0]),
    'given another': give(spec.given),
    'entered over it': enter(spec.entered[1]),
    'given nothing': give(undefined),
    'entered with nothing given': enter(spec.entered[2]),
    'given one again': give(spec.again),
  };
};

const expected = (name: string): unknown => {
  const { first, entered, given, none, again } = CASES[name] ?? expect.unreachable(name);
  return {
    drawn: [first, first],
    entered: [entered[0], first],
    'given another': [given, first],
    'entered over it': [entered[1], first],
    'given nothing': [none, first],
    'entered with nothing given': [entered[2], first],
    'given one again': [again, first],
  };
};

describe('unit · a control follows its prop and keeps its first value as the default', () => {
  test.each(names.registered)(
    '%s',
    (name) =>
      withMount(FILES.registered, (mounted) => {
        expect(lifeOf(mounted, name)).toEqual(expected(name));
      }),
    MOUNT_TIMEOUT_MS,
  );

  test.each(['DatePicker', 'DateRangePicker'])(
    '%s: a later value that is no date is an error, as at first, and empties no field',
    (name) =>
      withMount(FILES.registered, (island) => {
        const field = island.find(`[data-case="${name}"] input`) ?? expect.unreachable(name);
        // The reader's own first: the range they picked is not read from the props again.
        field.value = '2026-02-01';
        island.fire(field, 'change');
        // Where Solid says what an effect threw.
        const told = spyOn(console, 'error').mockImplementation(() => {});
        try {
          setters().set(name, '30/01/2026');
          island.flush();
          const [error] = told.mock.calls.flat();
          expect([Reflect.get(Object(error), 'code'), field.value]).toEqual([
            'X_UI_INVALID_VALUE',
            '2026-02-01',
          ]);
        } finally {
          told.mockRestore();
        }
      }),
    MOUNT_TIMEOUT_MS,
  );

  test(
    'a slider says where its thumb is, whoever moved it',
    () =>
      withMount(FILES.registered, (island) => {
        const says = (): string => island.text('[data-case="Slider"] output');
        setters().set('Slider', '55');
        island.flush();
        expect(says()).toBe('55');
        const thumb = island.find('[data-case="Slider"] input') ?? expect.unreachable('no slider');
        thumb.value = '30';
        island.fire(thumb, 'input');
        island.flush();
        expect(says()).toBe('30');
      }),
    MOUNT_TIMEOUT_MS,
  );
});

describe('unit · the same with no runtime registered', () => {
  test.each(names.plain)(
    '%s',
    (name) =>
      withMount(FILES.plain, (mounted) => {
        expect(lifeOf(mounted, name)).toEqual(expected(name));
      }),
    MOUNT_TIMEOUT_MS,
  );
});
