// The `islands` section: the default, the overlay merge, and the refusal `defineConfig` raises.
import { describe, expect, test } from 'bun:test';
import { defineConfig } from './config';
import { isUltimateError } from './errors';

describe('islands — default, merge and refusal', () => {
  test('off by default: every island is its own self-contained chunk', () => {
    expect(defineConfig({ name: 'app' }).islands).toEqual({
      sharedChunks: false,
      vendorSolid: false,
      vendorSolidAuto: true,
    });
  });

  test('the last layer that said it wins; one that said nothing keeps it', () => {
    const config = defineConfig({ name: 'app', islands: { sharedChunks: true } }, { islands: {} });
    expect(config.islands.sharedChunks).toBe(true);
  });

  test('a value that is not a boolean is X_CONFIG_INVALID, naming the key', () => {
    let cause = '';
    try {
      defineConfig({ name: 'app', islands: { sharedChunks: 'yes' as unknown as boolean } });
    } catch (error) {
      cause = isUltimateError(error) ? error.cause : `not an UltimateError: ${String(error)}`;
    }
    expect(cause).toContain('islands.sharedChunks must be true or false, not');
  });

  test('vendorSolid nobody said reads `false` and says so, through a second merge too', () => {
    const config = defineConfig({ name: 'app', islands: { sharedChunks: true } });
    const auto = {
      sharedChunks: true,
      vendorSolid: false,
      vendorSolidAuto: true,
    } as const;
    expect(config.islands).toEqual(auto);
    expect(defineConfig(config).islands).toEqual(auto);
    // Read as it always was: a boolean, never `undefined`.
    const read: boolean = config.islands.vendorSolid;
    expect(read).toBe(false);
  });

  test('an app’s own `false` is not the default’s, and outlives a layer nobody chose in', () => {
    const own = { sharedChunks: false, vendorSolid: false };
    const said = defineConfig({ name: 'app', islands: { vendorSolid: false } });
    expect(said.islands).toEqual(own);
    expect(defineConfig(said).islands).toEqual(own);
    const unsaid = defineConfig({ name: 'app' });
    expect(defineConfig(said, unsaid).islands).toEqual(own);
    expect(defineConfig(unsaid, said).islands).toEqual(own);
  });

  test('vendorSolid: merged per layer, refused when not a boolean', () => {
    const on = defineConfig({ name: 'app', islands: { vendorSolid: true } }, { islands: {} });
    expect(on.islands).toEqual({ sharedChunks: false, vendorSolid: true });
    const off = defineConfig(
      { name: 'app', islands: { vendorSolid: true } },
      { islands: { vendorSolid: false } },
    );
    expect(off.islands.vendorSolid).toBe(false);
    let cause = '';
    try {
      defineConfig({ name: 'app', islands: { vendorSolid: 1 as unknown as boolean } });
    } catch (error) {
      cause = isUltimateError(error) ? error.cause : `not an UltimateError: ${String(error)}`;
    }
    expect(cause).toContain('islands.vendorSolid must be true or false, not');
  });

  test('vendorSolid: null, from a config no compiler read, is refused and not taken for false', () => {
    let refused: unknown;
    try {
      defineConfig({ name: 'app', islands: { vendorSolid: null as unknown as boolean } });
    } catch (error) {
      refused = error;
    }
    expect(isUltimateError(refused) && refused.code).toBe('X_CONFIG_INVALID');
    expect(isUltimateError(refused) && refused.cause).toContain('islands.vendorSolid must be');
  });

  test('minChunkSize: absent when nobody said it, and the last layer that did wins', () => {
    const unsaid = defineConfig({ name: 'app' });
    expect(unsaid.islands).not.toHaveProperty('minChunkSize');
    const on = defineConfig({ name: 'app', islands: { minChunkSize: 16_384 } }, { islands: {} });
    expect(on.islands.minChunkSize).toBe(16_384);
    expect(defineConfig(on).islands).toEqual(on.islands);
    // A resolved layer that never said it leaves it, in either order; an explicit 0 turns it off.
    expect(defineConfig(on, unsaid).islands.minChunkSize).toBe(16_384);
    expect(defineConfig(unsaid, on).islands.minChunkSize).toBe(16_384);
    const zero = defineConfig({ name: 'app', islands: { minChunkSize: 0 } });
    expect(zero.islands.minChunkSize).toBe(0);
    expect(defineConfig(on, zero).islands.minChunkSize).toBe(0);
    expect(defineConfig(on, { islands: { minChunkSize: 0 } }).islands.minChunkSize).toBe(0);
  });

  // The bundler's own refusal is a TypeError in the middle of a build, naming no config key.
  test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '16kb', null])(
    'minChunkSize: %p is X_CONFIG_INVALID, naming the key',
    (said) => {
      let refused: unknown;
      try {
        defineConfig({ name: 'app', islands: { minChunkSize: said as unknown as number } });
      } catch (error) {
        refused = error;
      }
      expect(isUltimateError(refused) && refused.code).toBe('X_CONFIG_INVALID');
      expect(isUltimateError(refused) && refused.cause).toContain(
        'islands.minChunkSize must be a whole number of 0 or more, not',
      );
    },
  );
});
