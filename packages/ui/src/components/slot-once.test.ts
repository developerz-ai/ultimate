// Every optional JSX slot is built once per copy of its component. Built to see whether it was there
// and again to be drawn, a component handed as a `footer` ran twice, and the copy nobody saw kept its
// effects for as long as the page lived.

import '../theme/ambient';
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { nodesOf } from '@ultimat3/core/render-nodes';
import { browserSolid, runtimeOf, type Solid } from '../browser-fake-fixture';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';
import { Alert } from './Alert';
import { AppShell } from './AppShell';
import { BulkBar } from './BulkBar';
import { Card } from './Card';
import { Dialog } from './Dialog';
import { Drawer } from './Drawer';
import { EmptyState } from './EmptyState';
import { Form } from './Form';
import { Input } from './Input';
import { PageHeader } from './PageHeader';
import { Section } from './Section';
import { slotOnce } from './slot-once';
import { Tabs } from './Tabs';
import { Toolbar } from './Toolbar';

let solid: Solid;
beforeAll(async () => {
  solid = await browserSolid();
});
afterEach(clearSolidRuntime);

const noop = (): void => undefined;
type AnyComponent = (props: never) => unknown;
const SLOTS: readonly (readonly [
  string,
  AnyComponent,
  Readonly<Record<string, unknown>>,
  readonly string[],
])[] = [
  ['Alert', Alert, { children: 'x' }, ['icon']],
  ['AppShell', AppShell, { children: 'x' }, ['header', 'sidebar', 'footer', 'bottomNav']],
  ['BulkBar', BulkBar, {}, ['children']],
  ['Card', Card, { children: 'x' }, ['header', 'footer']],
  ['Dialog', Dialog, { open: false, title: 'D', onClose: noop, children: 'x' }, ['footer']],
  ['Drawer', Drawer, { open: false, title: 'D', onClose: noop, children: 'x' }, ['footer']],
  ['EmptyState', EmptyState, { title: 'E' }, ['icon', 'action']],
  ['Form', Form, { children: 'x', errorTitle: 'E' }, ['actions']],
  ['Input', Input, {}, ['prefix', 'suffix']],
  ['PageHeader', PageHeader, { title: 'P' }, ['media', 'actions']],
  ['Section', Section, { title: 'S', children: 'x' }, ['actions']],
  ['Tabs of links', Tabs, { items: [], value: '', hrefFor: String, label: 'T' }, ['children']],
  ['Toolbar', Toolbar, { label: 'T', children: 'x' }, ['actions']],
];

describe('unit · a JSX slot is built once', () => {
  test.each([...SLOTS])('%s', (_name, component, props, slots) => {
    setSolidRuntime(runtimeOf(solid));
    const built: Record<string, number> = {};
    const handed = Object.defineProperties(
      { ...props },
      Object.fromEntries(
        slots.map((slot) => [
          slot,
          {
            enumerable: true,
            get: () => {
              built[slot] = (built[slot] ?? 0) + 1;
              return `the ${slot}`;
            },
          },
        ]),
      ),
    );
    let dispose = (): void => undefined;
    const output = solid.createRoot((done) => {
      dispose = done;
      return component(handed as never);
    });
    nodesOf(output);
    expect(built).toEqual(Object.fromEntries(slots.map((slot) => [slot, 1])));
    dispose();
  });

  test('with no runtime registered the prop is read as it is', () => {
    let reads = 0;
    const read = slotOnce(() => {
      reads += 1;
      return reads;
    });
    expect([read(), read()]).toEqual([1, 2]);
  });
});
