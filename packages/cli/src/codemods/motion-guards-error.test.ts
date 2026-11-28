// The major 32 migration: the motion and effect guards gate in every app. A warning row, a released
// vendored copy and an edited vendored copy each end up gating; an error or off row, another
// guard's row and a second run are left alone.

import { describe, expect, test } from 'bun:test';
import { SHIPPED_GUARD_CONFIG } from '../guards-built-in';
import { shippedGuardSource } from '../templates/scaffold-guards';
import { memoryCodemodApp } from './codemod';
import { codemod } from './motion-guards-error';

const rows = (files: Record<string, string>): unknown =>
  JSON.parse(files[SHIPPED_GUARD_CONFIG] ?? 'null')?.severity;
const config = (severity: Record<string, string>): string => JSON.stringify({ severity });
const reportOnly = (name: string): string =>
  (shippedGuardSource(name) ?? '').replace(
    '\nexport const guard: Guard = {',
    "\nexport const guard: Guard = {\n  severity: 'warning',",
  );

describe('unit · codemod motion-guards-error', () => {
  test('a warning row for the three guards goes; every other row stays', async () => {
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({
        'motion-adapter': 'warning',
        'raw-frame-loop': 'warning',
        'effect-without-fallback': 'warning',
        'raw-motion-script': 'warning',
        'runtime-pin': 'warning',
        'unzoned-date': 'off',
      }),
    });
    const result = await codemod.run(app);
    expect(rows(app.files)).toEqual({
      'raw-motion-script': 'warning',
      'runtime-pin': 'warning',
      'unzoned-date': 'off',
    });
    expect(result.changed).toEqual([SHIPPED_GUARD_CONFIG]);
  });

  test('an error or off row is the app’s choice and is kept', async () => {
    const before = config({ 'motion-adapter': 'error', 'raw-frame-loop': 'off' });
    const app = memoryCodemodApp({ [SHIPPED_GUARD_CONFIG]: before });
    const result = await codemod.run(app);
    expect(app.files[SHIPPED_GUARD_CONFIG]).toBe(before);
    expect(result.changed).toEqual([]);
  });

  test('an unedited vendored copy and its unedited test are deleted', async () => {
    const copy = shippedGuardSource('motion-adapter') ?? '';
    expect(copy).not.toBe('');
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({}),
      'guards/motion-adapter.ts': copy,
      'guards/motion-adapter.test.ts': 'export {};\n',
    });
    const result = await codemod.run(app);
    expect(app.files['guards/motion-adapter.ts']).toBeUndefined();
    expect(app.files['guards/motion-adapter.test.ts']).toBeUndefined();
    expect(result.changed).toContain('guards/motion-adapter.ts');
  });

  test('an edited vendored copy keeps its edit and loses only the report-only line', async () => {
    const edited = reportOnly('raw-frame-loop').replace('frameLoop', 'frameLoop /* mine */');
    const app = memoryCodemodApp({ 'guards/raw-frame-loop.ts': edited });
    const result = await codemod.run(app);
    const after = app.files['guards/raw-frame-loop.ts'] ?? '';
    expect(after).toContain('/* mine */');
    expect(after).not.toContain("severity: 'warning'");
    expect(result.changed).toContain('guards/raw-frame-loop.ts');
  });

  test('a second run changes nothing', async () => {
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({ 'motion-adapter': 'warning' }),
      'guards/raw-frame-loop.ts': reportOnly('raw-frame-loop').replace(
        'frameLoop',
        'frameLoop /* x */',
      ),
    });
    await codemod.run(app);
    const once = { ...app.files };
    const again = await codemod.run(app);
    expect(app.files).toEqual(once);
    expect(again.changed).toEqual([]);
  });
});
