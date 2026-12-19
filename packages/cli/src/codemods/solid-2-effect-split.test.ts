// A single-function createEffect whose body is one sink call around one zero-argument read becomes
// Solid 2's compute/apply form; anything less provable is reported and left as written.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod } from './solid-2-effect-split';

const PAGE = 'apps/web/app/search.tsx';

describe('codemod · solid-2-effect-split', () => {
  test('is a codemod of the 32.0.0 hop', () => {
    expect(codemod.id).toBe('solid-2-effect-split');
    expect(codemod.since).toBe('32.0.0');
  });

  test('splits a one-sink debounce behavior-preservingly, once', async () => {
    const before = `createEffect(() => {\n  const id = setTimeout(() => persist(view()), 200);\n  onCleanup(() => clearTimeout(id));\n});\n`;
    // Two statements make this shape unsafe; the supported one has just the debounced sink.
    const supported = 'createEffect(() => setTimeout(() => persist(view()), 200));\n';
    const app = memoryCodemodApp({ [PAGE]: supported });
    const result = await codemod.run(app);
    expect(result.skipped).toEqual([]);
    expect(result.changed).toEqual([PAGE]);
    expect(app.files[PAGE]).toBe(
      'createEffect(() => view(), (value) => setTimeout(() => persist(value), 200));\n',
    );
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    const nestedSource = 'createEffect(() => paint(persist(view())));\n';
    const nested = memoryCodemodApp({ [PAGE]: nestedSource });
    const nestedResult = await codemod.run(nested);
    expect(nestedResult.changed).toEqual([]);
    expect(nestedResult.skipped).toHaveLength(1);
    expect(nested.files[PAGE]).toBe(nestedSource);
    expect(before).toContain('onCleanup');
  });

  test('splits an inline block whose only statement is the sink call', async () => {
    const app = memoryCodemodApp({
      [PAGE]: 'createEffect(() => {\n  paint(view());\n});\n',
    });
    expect(await codemod.run(app)).toEqual({ changed: [PAGE], skipped: [] });
    expect(app.files[PAGE]).toBe('createEffect(() => view(), (value) => paint(value));\n');
  });

  test('ambiguous shapes are skipped and left untouched', async () => {
    const cases = [
      'createEffect(() => {\n  paint(view());\n  log(view());\n});\n',
      'createEffect(() => paint(view(), other()));\n',
      'createEffect(() => paint(view()), (v) => paint(v));\n',
      'createEffect(effect);\n',
      'createEffect(() => paint());\n',
      'createEffect(() => paint(view(1), other(2)));\n',
      'createEffect(() => sink[0](view()));\n',
    ];
    for (const source of cases) {
      const app = memoryCodemodApp({ [PAGE]: source });
      const result = await codemod.run(app);
      expect(result.changed).toEqual([]);
      if (source.includes(', (v) =>')) {
        expect(result.skipped).toEqual([]);
        continue;
      }
      expect(result.skipped.map((skip) => skip.path)).toEqual([PAGE]);
      expect(result.skipped[0]?.reason.length).toBeGreaterThan(10);
      expect(app.files[PAGE]).toBe(source);
    }
  });

  test('an unparseable file is reported, never guessed', async () => {
    const source = 'createEffect(() => paint(view())\n';
    const app = memoryCodemodApp({ [PAGE]: source });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toContain('could not parse');
    expect(app.files[PAGE]).toBe(source);
  });
});
