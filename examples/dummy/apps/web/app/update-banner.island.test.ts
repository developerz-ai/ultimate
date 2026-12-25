/**
 * unit — the banner answers the worker only about a build this document is NOT running.
 *
 * The worker posts `AppUpdateAvailable` to every page it controls on activation, including a page
 * that was rendered by the very build it announces; a banner that took every message at its word
 * would offer a reload that changes nothing. And it asks as it mounts: the notice goes out once.
 */

import { APP_UPDATE_MESSAGE as APP_UPDATE_AVAILABLE } from '@ultimat3/core';
import { expect, test } from '@ultimat3/testing';
import { announcedBuild, mount } from './update-banner.island';

test('a build this document is not running is announced', () => {
  expect(announcedBuild({ type: APP_UPDATE_AVAILABLE, to: 'build-2' }, 'build-1')).toBe('build-2');
});

test('the build this document already runs is not news', () => {
  expect(announcedBuild({ type: APP_UPDATE_AVAILABLE, to: 'build-1' }, 'build-1')).toBeNull();
});

test('any other message the worker posts is not an update', () => {
  expect(announcedBuild({ type: 'x-outbox-drain' }, 'build-1')).toBeNull();
  expect(announcedBuild({ type: APP_UPDATE_AVAILABLE }, 'build-1')).toBeNull();
  expect(announcedBuild('AppUpdateAvailable', 'build-1')).toBeNull();
  expect(announcedBuild(null, 'build-1')).toBeNull();
});

/** `mount()` over a page with this service worker container; what the banner did, in its order. */
function mountedOver(container: object | undefined): void {
  const [realNavigator, realDocument] = [
    Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    Object.getOwnPropertyDescriptor(globalThis, 'document'),
  ];
  const put = (name: string, held: PropertyDescriptor | undefined): void => {
    if (held === undefined) Reflect.deleteProperty(globalThis, name);
    else Object.defineProperty(globalThis, name, held);
  };
  const stand = (value: object) => ({ configurable: true, value });
  Object.defineProperty(globalThis, 'navigator', stand({ serviceWorker: container }));
  Object.defineProperty(globalThis, 'document', stand({ querySelector: () => null }));
  try {
    mount({} as HTMLElement, { label: 'A new version is live.', action: 'Reload' })();
  } finally {
    put('navigator', realNavigator);
    put('document', realDocument);
  }
}

test('mounting, it asks the worker for the build it has announced already, listening first', () => {
  const steps: unknown[] = [];
  mountedOver({
    addEventListener: (type: string) => steps.push(type),
    removeEventListener: (type: string) => steps.push(`no more ${type}`),
    controller: { postMessage: (question: unknown) => steps.push(question) },
  });
  // The disposer lets go of the worker, which outlives the page.
  expect(steps).toEqual(['message', { type: APP_UPDATE_AVAILABLE }, 'no more message']);
});

test('a page no worker controls yet, or a browser without one, is asked nothing', () => {
  const steps: string[] = [];
  mountedOver({
    addEventListener: (type: string) => steps.push(type),
    removeEventListener: () => undefined,
    controller: null,
  });
  mountedOver(undefined);
  expect(steps).toEqual(['message']);
});
