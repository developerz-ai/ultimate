// `defineRoute({ navigation })`: one key, three values and the object form of a modal (prefetched,
// with a reserved loading height, or both), refused when it says anything else — an evidence GET that meant `'document'` and
// typed something else must fail at module evaluation, not be swapped in by the router.
import { describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { defineRoute } from './route';
import {
  isModalReserve,
  navigationModeOf,
  navigationPrefetches,
  type RouteNavigationDeclaration,
} from './route-navigation';

const route = (navigation: unknown) =>
  defineRoute({
    render: 'ssr',
    offline: 'network-only',
    meta: () => ({ title: 't', description: 'd' }),
    navigation: navigation as RouteNavigationDeclaration,
  });

describe('defineRoute navigation', () => {
  test('inherited modal and prefetch properties do not opt a route in', () => {
    expect(() =>
      route(Object.assign(Object.create({ modal: true }), { prefetch: 'intent' })),
    ).toThrow();
    const inherited = Object.assign(Object.create({ prefetch: 'intent' }), { modal: true });
    expect(() => route(inherited)).toThrow();
    expect(navigationPrefetches(inherited)).toBe(false);
  });

  test('an inherited modal reserve is not emitted', () => {
    const declaration = Object.assign(Object.create({ modalReserve: '30px' }), {
      render: 'ssr',
      offline: 'network-only',
      meta: () => ({ title: 't' }),
      navigation: { modal: true, prefetch: 'intent' },
    });
    expect(defineRoute(declaration).modalReserve).toBeUndefined();
  });

  test('a non-prefetched modal retains its separately declared reserve', () => {
    const declared = defineRoute({
      render: 'ssr',
      offline: 'network-only',
      meta: () => ({ title: 't' }),
      navigation: 'modal',
      modalReserve: '30rem',
    });
    expect(declared.modalReserve).toBe('30rem');
    expect(navigationPrefetches(declared.navigation)).toBe(false);
  });

  test('a reserve on a non-modal route is refused', () => {
    expect(() =>
      defineRoute({
        render: 'ssr',
        offline: 'network-only',
        meta: () => ({ title: 't' }),
        navigation: 'document',
        modalReserve: '30rem',
      }),
    ).toThrow();
  });

  test.each([
    ['doc'],
    ['soft'],
    ['dialog'],
    [true],
    [''],
    [null],
    [{}],
    [{ modal: true }],
    [{ prefetch: 'intent' }],
    [{ modal: false, prefetch: 'intent' }],
    [{ modal: true, prefetch: true }],
    [{ modal: true, prefetch: 'hover' }],
    [{ modal: true, prefetch: 'intent', extra: 1 }],
    [['modal']],
    [{ modal: true, reserve: '30px' }],
    [{ modal: true, reserve: '1e3rem' }],
    [{ modal: true, reserve: '0rem' }],
    [{ modal: true, reserve: '0.5rem' }],
    [{ modal: true, reserve: '81rem' }],
    [{ modal: true, reserve: '-3rem' }],
    [{ modal: true, reserve: ' 30rem' }],
    [{ modal: true, reserve: '30rem;color:red' }],
    [{ modal: true, reserve: 30 }],
    [{ modal: true, reserve: undefined }],
    [{ modal: false, reserve: '30rem' }],
    [{ modal: true, prefetch: 'hover', reserve: '30rem' }],
    [{ modal: true, prefetch: 'intent', reserve: '30rem', extra: 1 }],
    [{ reserve: '30rem' }],
  ])('%p is refused by code', (value) => {
    try {
      route(value);
    } catch (error) {
      if (!isUltimateError(error)) return expect.unreachable('a coded refusal');
      expect(error.code).toBe('X_ROUTE_NAVIGATION_INVALID');
      return;
    }
    expect.unreachable(`navigation: ${String(value)} was accepted`);
  });

  test("'prefetch', 'document' and 'modal' are kept on the descriptor; absent stays absent", () => {
    expect(route('prefetch').navigation).toBe('prefetch');
    expect(route('document').navigation).toBe('document');
    expect(route('modal').navigation).toBe('modal');
    expect(
      'navigation' in
        defineRoute({ render: 'ssr', offline: 'network-only', meta: () => ({ title: 't' }) }),
    ).toBe(false);
  });

  test("{ modal: true, prefetch: 'intent' } is kept: a modal, and a prefetch the server answers", () => {
    const declared = route({ modal: true, prefetch: 'intent' }).navigation;
    expect(declared).toEqual({ modal: true, prefetch: 'intent' });
    expect(navigationModeOf(declared)).toBe('modal');
    expect(navigationPrefetches(declared)).toBe(true);
  });

  test.each([
    [undefined, undefined, false],
    ['prefetch', 'prefetch', true],
    ['document', 'document', false],
    ['modal', 'modal', false],
  ] as const)('%p reads as mode %p, prefetched %p', (declared, mode, prefetched) => {
    expect(navigationModeOf(declared)).toBe(mode);
    expect(navigationPrefetches(declared)).toBe(prefetched);
  });

  test('a prefetched modal can also reserve its loading height', () => {
    const declared = defineRoute({
      render: 'ssr',
      offline: 'network-only',
      meta: () => ({ title: 't' }),
      navigation: { modal: true, prefetch: 'intent' },
      modalReserve: '1.5rem',
    });
    expect(declared.modalReserve).toBe('1.5rem');
    expect(navigationPrefetches(declared.navigation)).toBe(true);
  });

  test.each(['30px', '1e3rem', '0rem', '81rem', undefined, 30])(
    'invalid modalReserve %p is refused',
    (value) => {
      expect(() =>
        defineRoute({
          render: 'ssr',
          offline: 'network-only',
          meta: () => ({ title: 't' }),
          navigation: 'modal',
          modalReserve: value as `${number}rem`,
        }),
      ).toThrow();
    },
  );

  test('isModalReserve: a plain rem length inside the bound, nothing else', () => {
    expect(['1rem', '12rem', '30.25rem', '80rem'].every(isModalReserve)).toBe(true);
    expect(['80.01rem', '0.99rem', '30', '30REM', 'rem', '.5rem', null].some(isModalReserve)).toBe(
      false,
    );
  });
});
