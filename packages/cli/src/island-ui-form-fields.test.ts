// Every form control of `@ultimat3/ui` in a REAL island, against one defect: a control rebuilt, or
// its value written back, because something BESIDE it changed. Typed text went blank when its error
// appeared. The list of controls is read from the components, so a new one cannot miss the rule.
// Focus is the node's: a control that is the same node, still in place, has not lost it. A browser
// says so for the README's form in `ui-form-fields.e2e.test.ts`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path API — nothing native joins paths.
import { join } from 'node:path';
import type { MountedIsland } from '@ultimat3/testing';
import { mountIsland } from '@ultimat3/testing';
import { buildIslands } from './island-bundle';
import type { FixtureApp } from './templates/island-fixture';
import { fixtureAppRoot } from './templates/island-fixture';

const FILE = 'apps/web/site/form-fields.island.tsx';
const COMPONENTS = join(import.meta.dir, '..', '..', 'ui', 'src', 'components');

/** One control: its markup, where it is, and what a person puts into it. */
interface Field {
  /** The component files whose native control this drives. */
  readonly files: readonly string[];
  readonly jsx: string;
  readonly selector: string;
  /** What is typed or picked; `true` is a tick. Absent for a file input: no script may fill one. */
  readonly enters?: string | true;
}

// `error()`, `label()` and `busy()` are the island's signals: the three things that change.
const NEIGHBOURS = `aria-invalid={error() !== undefined} aria-describedby={error()} disabled={busy()}`;
const OPTIONS = `[{ value: 'a', label: label() + ' a', disabled: busy() }, { value: 'b', label: label() + ' b' }, { value: 'c', label: 'c' }]`;
const inField = (control: string): string =>
  `<UI.Field label={label()} hint={label()} error={error()} required={busy()}>{(control) => ${control}}</UI.Field>`;

const selectable = (name: string): string =>
  `<UI.DataTable caption={label()} emptyTitle="" columns={[{ key: 'id', header: label(), cell: (row) => row.name }]}
      rows={[{ id: '1', name: label() }]} rowKey={(row) => row.id}
      selection={{ name: '${name}', value: { kind: 'keys', keys: [] }, label: (row) => row.name, matching: { name: '${name}-all', filter: 'q', count: label().length } }} />`;

const FIELDS: Readonly<Record<string, Field>> = {
  'Input in a Field': {
    files: ['Input'],
    jsx: inField('<UI.Input {...control} name="input" onChange={heard} />'),
    selector: 'input[name="input"]',
    enters: 'typed',
  },
  Input: {
    files: ['Input'],
    jsx: `<UI.Input name="bare" onChange={heard} ${NEIGHBOURS} placeholder={label()} />`,
    selector: 'input[name="bare"]',
    enters: 'typed',
  },
  'Input given a value': {
    files: ['Input'],
    jsx: `<UI.Input name="given" value="stored" onChange={heard} ${NEIGHBOURS} />`,
    selector: 'input[name="given"]',
    enters: 'typed',
  },
  'Textarea in a Field': {
    files: ['Textarea'],
    jsx: inField('<UI.Textarea {...control} name="area" value="stored" />'),
    selector: 'textarea',
    enters: 'typed',
  },
  'Checkbox in a Field': {
    files: ['Checkbox'],
    jsx: inField(
      '<UI.Checkbox {...control} name="check" onChange={heard} label={label()} disabled={busy()} />',
    ),
    selector: 'input[name="check"]',
    enters: true,
  },
  Switch: {
    files: ['Switch'],
    jsx: `<UI.Switch name="switch" onChange={heard} label={label()} aria-describedby={error()} disabled={busy()} />`,
    selector: 'input[name="switch"]',
    enters: true,
  },
  Radio: {
    files: ['Radio'],
    jsx: `<UI.Radio name="radio" onChange={heard} legend={label()} options={${OPTIONS}} aria-describedby={error()} disabled={busy()} required={busy()} />`,
    selector: 'input[name="radio"][value="b"]',
    enters: true,
  },
  Select: {
    files: ['Select'],
    jsx: `<UI.Select name="select" onChange={heard} placeholder={label()} options={${OPTIONS}} ${NEIGHBOURS} />`,
    selector: 'select[name="select"]',
    enters: 'b',
  },
  Slider: {
    files: ['Slider'],
    jsx: `<UI.Slider name="slider" label={label()} value={10} format={(n) => label() + n} aria-describedby={error()} disabled={busy()} />`,
    selector: 'input[name="slider"]',
    enters: '40',
  },
  DatePicker: {
    files: ['DatePicker'],
    jsx: `<UI.DatePicker name="date" value="2026-01-30" aria-label={label()} ${NEIGHBOURS} />`,
    selector: 'input[name="date"]',
    enters: '2026-03-04',
  },
  DateRangePicker: {
    files: ['DateRangePicker'],
    jsx: `<UI.DateRangePicker fromName="from" toName="to" legend={label()} from="2026-01-01" max={busy() ? '2027-01-01' : undefined} />`,
    selector: 'input[name="from"]',
    enters: '2026-03-04',
  },
  TimeRangePicker: {
    files: ['TimeRangePicker'],
    jsx: `<UI.TimeRangePicker label={label()} timeZone="UTC" range={range()} />`,
    selector: 'input[name="start"]',
    enters: '2026-03-04T10:00',
  },
  Combobox: {
    files: ['Combobox'],
    jsx: `<UI.Combobox name="combobox" options={${OPTIONS}} ${NEIGHBOURS} />`,
    selector: 'input[name="combobox"]',
    enters: 'typed',
  },
  SearchableSelect: {
    files: ['SearchableSelect'],
    jsx: `<UI.SearchableSelect name="searchable" id="searchable" options={${OPTIONS}} ${NEIGHBOURS} />`,
    selector: '#searchable',
    enters: 'typed',
  },
  FileInput: {
    files: ['FileInput'],
    jsx: `<UI.FileInput name="file" ${NEIGHBOURS} progress={busy() ? 0.5 : undefined} />`,
    selector: 'input[name="file"]',
  },
  Dropzone: {
    files: ['Dropzone'],
    jsx: `<UI.Dropzone name="zone" label={label()} hint={error()} onSelect={() => {}} ${NEIGHBOURS} />`,
    selector: 'input[name="zone"]',
  },
  'LogViewer filter': {
    files: ['LogViewer'],
    jsx: `<UI.LogViewer label={label()} lines={[{ id: '1', text: label() }]} />`,
    selector: 'input[type="search"]',
    enters: 'typed',
  },
  'DataTable row box in a posted form': {
    files: ['selection-control'],
    jsx: selectable('rows'),
    selector: 'input[name="rows"]',
    enters: true,
  },
  // Its count is the label's length, and changes with it.
  'BulkBar box in a posted form': {
    files: ['BulkBar'],
    jsx: selectable('page'),
    selector: 'input[name="page-all"]',
    enters: true,
  },
};

/** Files that draw a native control no case above drives, and why that is right. */
const NOT_DRIVEN: Readonly<Record<string, string>> = {
  CommandPalette: '`query` is required: the caller holds the text and hands every key back',
  SearchableSelectNative: 'the server’s half: SearchableSelect replaces it as it mounts',
  'markdown-nodes': 'a task list’s box is disabled text, never a field',
  'menu-native': 'hidden inputs only',
  'sort-surface': 'the move form of a page without script; dragging replaces it',
};

const ISLAND = `import {
  createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup,
  runWithOwner, untrack, useContext,
} from 'solid-js';
import { render } from '@solidjs/web';
import * as UI from '@ultimat3/ui';

export function mount(el: HTMLElement): () => void {
  UI.setSolidRuntime({ createContext, useContext, createSignal, createMemo, createEffect, onCleanup, createRoot, getOwner, runWithOwner, untrack });
  const heard = () => {};
  const [error, setError] = createSignal<string | undefined>(undefined);
  const [label, setLabel] = createSignal('Before');
  const [busy, setBusy] = createSignal(false);
  const range = () => ({
    preset: undefined, invalid: error() !== undefined, action: '/', hidden: [], timeZone: 'UTC',
    presets: [{ id: 'day', label: label() }], names: { preset: 'p', from: 'start', to: 'end' },
    local: { from: '2026-01-01T00:00', to: '2026-01-02T00:00' }, href: () => '/',
  });
  Object.assign(globalThis, { __fields: { setError, setLabel, setBusy } });
  return render(() => <>${Object.entries(FIELDS)
    .map(([name, field]) => `<div data-case=${JSON.stringify(name)}>${field.jsx}</div>`)
    .join('\n')}</>, el);
}
`;

interface Setters {
  setError(text: string | undefined): void;
  setLabel(text: string): void;
  setBusy(on: boolean): void;
}
/** What changes beside the control, in the order a refused submit does it. */
const CHANGES: readonly (readonly [string, (set: Setters) => void])[] = [
  ['its error appears', (set) => set.setError('refused')],
  ['its label changes', (set) => set.setLabel('After')],
  ['it, and the option beside the pick, is disabled', (set) => set.setBusy(true)],
  ['it is enabled again', (set) => set.setBusy(false)],
  ['its error goes', (set) => set.setError(undefined)],
];

let app: FixtureApp | undefined;
let mounted: MountedIsland | undefined;
/** Per control, what it was after each change: read once, so one run names every control at fault. */
const seen = new Map<string, readonly (readonly [string, string])[]>();
const unhurt = (): (readonly [string, string])[] => CHANGES.map(([change]) => [change, 'kept']);

beforeAll(async () => {
  app = await fixtureAppRoot('ui-form-fields', [{ path: FILE, contents: ISLAND }]);
  const island = await mountIsland({ build: buildIslands, root: app.path, file: FILE });
  mounted = island;
  // SearchableSelect swaps the server's select for its field one microtask after it mounts.
  await Promise.resolve();
  island.flush();
  const at = (name: string) =>
    island.find(`[data-case="${name}"] ${FIELDS[name]?.selector}`) ??
    expect.unreachable(`${name} drew no ${FIELDS[name]?.selector}`);
  const nodes = new Map(Object.keys(FIELDS).map((name) => [name, at(name)]));
  for (const [name, node] of nodes) {
    const enters = FIELDS[name]?.enters;
    if (enters === true) node.checked = true;
    else if (enters !== undefined) node.value = enters;
    if (enters === undefined) continue;
    island.fire(node, 'input');
    island.fire(node, 'change');
  }
  const verdict = (name: string): string => {
    const node = nodes.get(name);
    const now = island.find(`[data-case="${name}"] ${FIELDS[name]?.selector}`);
    if (now !== node || now === null) return 'another node: focus is lost';
    const enters = FIELDS[name]?.enters;
    if (enters === undefined) return 'kept';
    const holds = enters === true ? now.checked : now.value;
    return holds === enters ? 'kept' : `holds ${JSON.stringify(holds)}`;
  };
  const rows = new Map(Object.keys(FIELDS).map((name) => [name, [] as [string, string][]]));
  const set = Reflect.get(globalThis, '__fields') as Setters;
  for (const [change, apply] of CHANGES) {
    apply(set);
    island.flush();
    for (const [name, row] of rows) row.push([change, verdict(name)]);
  }
  for (const [name, row] of rows) seen.set(name, row);
}, 60_000);

afterAll(() => {
  mounted?.[Symbol.dispose]();
  app?.[Symbol.dispose]();
  Reflect.deleteProperty(globalThis, '__fields');
});

describe('unit · a form control keeps what was entered when something beside it changes', () => {
  test.each(Object.keys(FIELDS))('%s', (name) => {
    expect(seen.get(name)).toEqual(unhurt());
  });

  test('every component that draws a native control is driven here, or says why not', async () => {
    const drawn: string[] = [];
    for await (const file of new Bun.Glob('*.tsx').scan(COMPONENTS)) {
      const source = await Bun.file(join(COMPONENTS, file)).text();
      if (/^(?!\s*(\/\/|\*)).*<(input|select|textarea)\b/m.test(source)) {
        drawn.push(file.replace('.tsx', ''));
      }
    }
    const known = [
      ...Object.values(FIELDS).flatMap((field) => field.files),
      ...Object.keys(NOT_DRIVEN),
    ];
    expect(drawn.sort()).toEqual([...new Set(known)].sort());
  });
});
