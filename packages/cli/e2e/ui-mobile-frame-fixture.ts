// The pages `ui-mobile-frame.e2e.test.ts` opens: one island that draws another page of
// `@ultimat3/ui`'s frame for each path, and the document that mounts it.

/** The island's source. A path it does not know draws the frame with a list and a sheet. */
export const ISLAND = `import {
  createContext,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  untrack,
  useContext,
} from 'solid-js';
import { render } from '@solidjs/web';
import {
  AppShell,
  Badge,
  BottomNav,
  ConfirmDialog,
  DataTable,
  Drawer,
  Button,
  NavList,
  PageHeader,
  PullToRefresh,
  setSolidRuntime,
  Toaster,
  toastStore,
} from '@ultimat3/ui';

const PLACES = [
  { label: 'Feed', href: '/feed', icon: '·' },
  { label: 'Runs', href: '/runs', icon: '·' },
  { label: 'Settings', href: '/settings', icon: '·' },
];

const Asked = (props) => (
  <ConfirmDialog class={props.class} trigger="Stop run" title="Stop it?" consequence="It ends." confirmLabel="Stop" action="/stop" />
);

const Selectable = (props) => (
  <AppShell
    stickyHeader={props.sticky}
    header={<strong>Frame</strong>}
    sidebar={<NavList items={PLACES} currentHref="/runs" />}
    bottomNav={<BottomNav items={PLACES} currentHref="/runs" />}
  >
    <p><Badge class="alone">Ready</Badge></p>
    <p><Asked class="asked-alone" /></p>
    <DataTable
      caption="Runs"
      rows={Array.from({ length: 30 }, (_, i) => ({ id: 'run-' + i }))}
      rowKey={(row) => row.id}
      columns={[
        { key: 'id', header: 'Id', cell: (row) => row.id },
        { key: 'state', header: 'State', cell: () => <Badge class="carded">Ready</Badge> },
        { key: 'links', header: 'Links', cell: () => [<a class="one" href="#a">Log</a>, ' ', <a class="two" href="#b">Diff</a>] },
        { key: 'stop', header: 'Stop', cell: (row) => (row.id === 'run-0' ? <Asked class="asked" /> : '') },
        { key: 'cost', header: 'Cost', numeric: true, cell: (row) => (row.id === 'run-0' ? <Asked class="asked-cost" /> : '7') },
      ]}
      selection={{
        name: 'ids',
        form: 'bulk',
        value: { kind: 'keys', keys: [] },
        label: (row) => 'Select ' + row.id,
        actions: <button id="stop" type="submit" form="bulk">Stop</button>,
      }}
    />
  </AppShell>
);

// Mounted beside the shell, as an app mounts the one that outlives its pages.
const saying = (message, placement) => {
  const store = toastStore();
  store.show({ message, dwell: 'sticky' });
  return <Toaster store={store} label={message} placement={placement} />;
};
const Noted = () => (
  <>
    <AppShell
      header={<button type="button" class="account">Account</button>}
      sidebar={<NavList items={PLACES} currentHref="/feed" />}
      bottomNav={<BottomNav items={PLACES} currentHref="/feed" />}
    >
      <p>Body</p>
    </AppShell>
    {saying('Saved')}
    {saying('Refused', 'block-start-inline-end')}
  </>
);
const Keyed = () => <Selectable sticky />;
const Linked = () => {
  const lines = () => Array.from({ length: 60 }, (_, i) => <p>Line {i + 1}</p>);
  return (
    <AppShell
      header={<strong>Frame</strong>}
      sidebar={<NavList items={PLACES} currentHref="/feed" />}
      bottomNav={<BottomNav items={PLACES} currentHref="/feed" />}
    >
      <a id="jump" href="#section">To the section</a>
      {lines()}
      <h2 id="section">Section</h2>
      {lines()}
    </AppShell>
  );
};
// Three that fit a narrow screen one under another, and one label longer than such a screen is wide.
const Headed = () => (
  <PageHeader
    title="Redenumește calculatorul"
    actions={[
      <Button>Exportă</Button>,
      <Button>Adaugă un calculator</Button>,
      <Button>Sincronizeazătoatecalculatoareledinbiroulprincipal</Button>,
      <a id="plain" href="#a">Sincronizeazătoatecalculatoareledinbiroulprincipal</a>,
    ]}
  />
);
const Both = () => <><Selectable />{saying('Saved')}</>;

export function mount(el: HTMLElement): void {
  setSolidRuntime({ createContext, useContext, createSignal, createMemo, createEffect, onCleanup, createRoot, getOwner, runWithOwner, untrack });
  const Page = { '/table': Selectable, '/keys': Keyed, '/linked': Linked, '/toast': Noted, '/both': Both, '/headed': Headed }[location.pathname];
  if (Page !== undefined) {
    render(() => <Page />, el);
    return;
  }
  const [open, setOpen] = createSignal(false);
  const host = window as unknown as { __refreshes: number };
  host.__refreshes = 0;
  render(
    () => (
      <AppShell
        header={<strong>Frame</strong>}
        sidebar={<NavList items={PLACES} currentHref="/feed" />}
        bottomNav={<BottomNav items={PLACES} currentHref="/feed" />}
      >
        <button type="button" id="open-sheet" onClick={() => setOpen(true)}>Comments</button>
        <PullToRefresh
          onRefresh={() => {
            host.__refreshes += 1;
            return Promise.resolve();
          }}
          onError={() => undefined}
        >
          <ul id="rows">
            {Array.from({ length: 60 }, (_, i) => (
              <li id={i === 59 ? 'last' : undefined}>Row {i + 1}</li>
            ))}
          </ul>
        </PullToRefresh>
        <Drawer open={open()} side="block-end" grabber title="Comments" onClose={() => setOpen(false)}>
          <p>Sheet body</p>
        </Drawer>
      </AppShell>
    ),
    el,
  );
}
`;

/**
 * The test's one stand-in: headless desktop Chrome answers `(pointer: fine)`, where the pull is
 * deliberately off. Every other media query is the browser's own.
 */
const COARSE = `<script>
const realMatch = window.matchMedia.bind(window);
window.matchMedia = (query) =>
  query === '(pointer: fine)' ? { matches: false, media: query, addEventListener() {}, removeEventListener() {} } : realMatch(query);
window.__errors = [];
addEventListener('error', (event) => window.__errors.push(String(event.message)));
addEventListener('unhandledrejection', (event) => window.__errors.push(String(event.reason)));
</script>`;

/** `url` is the built island, `css` every sheet the page wears. */
export const documentFor = (
  url: string,
  css: string,
  dir: 'ltr' | 'rtl',
): string => `<!doctype html>
<html lang="en" dir="${dir}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, viewport-fit=cover"><style>${css}</style>${COARSE}</head>
<body><div id="root"></div><script type="module">
import(${JSON.stringify(url)})
  .then((island) => island.mount(document.getElementById('root'), {}))
  .catch((error) => window.__errors.push(String(error && error.stack ? error.stack : error)))
  .finally(() => { window.__done = true; });
</script></body></html>`;
