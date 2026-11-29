// The major-32 migration for `repo-unbounded`: an app scaffolded before 31.23 held it report-only —
// a `warning` row the `vendored-guards` codemod wrote, or a vendored report-only copy. Each ends up
// gating; an `error` or `off` row and every other guard's row are left alone.

import { describe, expect, test } from 'bun:test';
import { SHIPPED_GUARD_CONFIG } from '../guards-built-in';
import { shippedGuardSource } from '../templates/scaffold-guards';
import { memoryCodemodApp } from './codemod';
import { codemod } from './repo-unbounded-error';

const rows = (files: Record<string, string>): unknown =>
  JSON.parse(files[SHIPPED_GUARD_CONFIG] ?? 'null')?.severity;
const config = (severity: Record<string, string>): string => JSON.stringify({ severity });

describe('unit · codemod repo-unbounded-error', () => {
  test('its warning row goes; another guard’s warning row stays', async () => {
    const app = memoryCodemodApp({
      [SHIPPED_GUARD_CONFIG]: config({ 'repo-unbounded': 'warning', 'runtime-pin': 'warning' }),
    });
    const result = await codemod.run(app);
    expect(rows(app.files)).toEqual({ 'runtime-pin': 'warning' });
    expect(result.changed).toEqual([SHIPPED_GUARD_CONFIG]);
  });

  test('an off row is the app’s choice and is kept', async () => {
    const before = config({ 'repo-unbounded': 'off' });
    const app = memoryCodemodApp({ [SHIPPED_GUARD_CONFIG]: before });
    expect((await codemod.run(app)).changed).toEqual([]);
    expect(app.files[SHIPPED_GUARD_CONFIG]).toBe(before);
  });

  test('an edited report-only vendored copy keeps its edit and loses the severity line', async () => {
    const reportOnly = (shippedGuardSource('repo-unbounded') ?? '')
      .replace(
        '\nexport const guard: Guard = {',
        "\nexport const guard: Guard = {\n  severity: 'warning',",
      )
      .replace('const BOUNDS', '/* mine */ const BOUNDS');
    expect(reportOnly).toContain("severity: 'warning'");
    const app = memoryCodemodApp({ 'guards/repo-unbounded.ts': reportOnly });
    await codemod.run(app);
    expect(app.files['guards/repo-unbounded.ts']).toContain('/* mine */');
    expect(app.files['guards/repo-unbounded.ts']).not.toContain("severity: 'warning'");
  });
});
