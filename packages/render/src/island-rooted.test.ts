// A module every page shares (a frame, a layout) declares its island once, from the app root:
// `~/apps/…`. A leading `/` keeps its old meaning, the route file's own directory.

import { beforeEach, describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import {
  clearDeclaredIslands,
  drainDeclaredIslands,
  island,
  islandModuleId,
  isRootedIslandSrc,
} from './island';

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof UltimateError ? error.code : `not-an-UltimateError: ${String(error)}`;
  }
  return 'did-not-throw';
};

beforeEach(() => {
  clearDeclaredIslands();
});

describe('island · a src from the app root, for a module every page shares', () => {
  test('is declared once and drained into no route: the first importer is not billed for it', () => {
    island({ src: '~/apps/web/shared/palette.island.tsx' });
    island({ src: './cart.island.tsx' });
    expect(drainDeclaredIslands().map((spec) => spec.moduleId)).toEqual(['cart']);
  });

  test('its id is its path from the root, the same on every route', () => {
    expect(islandModuleId('~/apps/web/shared/palette.island.tsx')).toBe('apps-web-shared-palette');
    expect(isRootedIslandSrc('~/apps/web/shared/palette.island.tsx')).toBe(true);
    expect(isRootedIslandSrc('./palette.island.tsx')).toBe(false);
    // A leading `/` is the route's directory, as before: drained into the route like `./`.
    expect(isRootedIslandSrc('/palette.island.tsx')).toBe(false);
  });

  test('a rooted src that is not a plain path from the root is refused where it is written', () => {
    for (const src of [
      '~//cdn.example/x.island.tsx',
      '~/apps/../x.island.tsx',
      '~/apps/./web/x.island.tsx',
    ]) {
      expect(codeOf(() => island({ src }))).toBe('X_ISLAND_INVALID');
    }
    expect(drainDeclaredIslands()).toEqual([]);
  });
});
