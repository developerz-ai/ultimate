// The islands `ui-form-fields.e2e.test.ts` opens: the README's own form with its submit refused, every
// field beside signals that change around it, and the lists a key moves the focus in.

// why: Bun exposes no path API — nothing native joins paths.
import { join } from 'node:path';

const README = join(import.meta.dir, '..', '..', 'ui', 'README.md');
/** The documented form, word for word: the block that exports it. */
export const documented = (await Bun.file(README).text())
  .split('```tsx\n')
  .map((block) => block.split('\n```')[0] ?? '')
  .filter((block) => block.includes('export function CreatePostForm('));

const RUNTIME =
  'createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup, runWithOwner, untrack, useContext';
const island = (imports: string, body: string): string => `import { ${RUNTIME} } from 'solid-js';
import { render } from '@solidjs/web';
import { mountOver } from '@ultimat3/render/client';
import * as UI from '@ultimat3/ui';
${imports}
export function mount(el: HTMLElement): () => void {
  UI.setSolidRuntime({ ${RUNTIME} });
  ${body}
}
`;

const OPTIONS = [
  { value: 'a', label: 'A' },
  { value: 'b', label: 'B' },
];
/** Drawn by the server, then by the island over it: `error` and `label` are what changes beside. */
export const FIELDS = {
  title: { name: 'title', id: 'title', value: 'stored' },
  body: { name: 'body', value: 'stored' },
  agree: { name: 'agree', label: 'Agree', checked: true },
  pick: { name: 'pick', value: 'a', options: OPTIONS },
  level: { name: 'level', label: 'Level', value: 10 },
};

export const FILES = {
  form: 'apps/web/site/readme-form.island.tsx',
  fields: 'apps/web/site/fields.island.tsx',
  keys: 'apps/web/site/keys.island.tsx',
} as const;
export type Page = keyof typeof FILES;

export const ISLANDS: Readonly<Record<Page, string>> = {
  form: island(
    "import { CreatePostForm } from './create-post-form';",
    `const refused = { code: 'X_INPUT_INVALID', meta: { issues: [{ path: 'title', message: 'too long', rule: 'string.max' }] } };
  Object.assign(globalThis, { createPost: {}, api: { createPost: () => Promise.reject(refused) } });
  return mountOver(el, (root) => render(() => <UI.UiProvider locale="en"><CreatePostForm /></UI.UiProvider>, root));`,
  ),
  fields: island(
    '',
    `const F = ${JSON.stringify(FIELDS)};
  const [error, setError] = createSignal<string | undefined>(undefined);
  const [day, setDay] = createSignal('2026-01-30');
  const [max, setMax] = createSignal(100);
  const [given, setGiven] = createSignal({ pick: 'a', city: 'Bern' });
  Object.assign(window, { setError, setDay, setMax, setGiven, zones: [] });
  const bad = () => error() !== undefined;
  return mountOver(el, (root) => render(() => <UI.UiProvider locale="en">
    <UI.Input {...F.title} aria-invalid={bad()} />
    <UI.Textarea {...F.body} aria-invalid={bad()} />
    <UI.Checkbox {...F.agree} aria-invalid={bad()} />
    <UI.Select {...F.pick} value={given().pick} aria-invalid={bad()} />
    <UI.Radio name="tone" legend="Tone" value={given().pick} options={F.pick.options} required={bad()} />
    <UI.Slider {...F.level} max={max()} format={(n) => n + ' dB'} />
    <UI.Combobox name="city" value={given().city} options={[{ value: 'Bern' }, { value: 'Oslo' }]} aria-invalid={bad()} />
    <UI.SearchableSelect id="zone" name="zone" value={given().pick} options={F.pick.options} onChange={(zone) => window.zones.push(zone)} />
    <UI.Input name="due" type="date" aria-label="Due" aria-invalid={bad()} />
    <UI.DatePicker name="day" aria-label="Day" value={day()} aria-invalid={bad()} />
  </UI.UiProvider>, root));`,
  ),
  keys: island(
    '',
    `const all = Array.from({ length: 12 }, (_, i) => ({ id: 'r' + i, name: 'Row ' + i }));
  const [at, setAt] = createSignal(0);
  const [sort, setSort] = createSignal<UI.SortState | undefined>(undefined);
  const [day, setDay] = createSignal<string | undefined>(undefined);
  const [broken, setBroken] = createSignal<unknown>(undefined);
  Object.assign(window, { setBroken });
  const cursor = (to: number) => (to >= 0 && to < 12 ? String(to) : undefined);
  return mountOver(el, (root) => render(() => <UI.UiProvider locale="en">
    <UI.Calendar value={day() ?? '2026-01-30'} onSelect={setDay}
      isDisabled={(date) => day() !== undefined && date < day()!} />
    <UI.DataTable caption="Rows" emptyTitle="None" rowKey={(row) => row.id} rows={all.slice(at(), at() + 5)}
      columns={[{ key: 'name', header: 'Name', sortable: true, cell: (row) => row.name }]}
      error={broken()} onRetry={() => {}} sort={sort()} onSortChange={setSort} onCursor={(to: string) => setAt(Number(to))}
      nextCursor={cursor(at() + 5)} prevCursor={cursor(at() - 5)} />
    <UI.SearchableSelect id="tags" name="tags" multiple value={['a', 'b']} options={${JSON.stringify(OPTIONS)}} />
  </UI.UiProvider>, root));`,
  ),
};
