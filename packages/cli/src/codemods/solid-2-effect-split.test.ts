// Solid 2 has no one-function createEffect. The two shapes whose split is mechanical — one sink
// call around one read, and the debounce (a read, a setTimeout, its onCleanup) — become the
// compute/apply form Biome prints; every other one-function effect is reported and left as written.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod } from './solid-2-effect-split';

const PAGE = 'apps/web/app/search/search.tsx';
const BIOME = JSON.stringify({ formatter: { indentStyle: 'space', lineWidth: 100 } });
const IMPORT = "import { createEffect, createSignal, onCleanup } from 'solid-js';\n\n";

const run = async (body: string, head = IMPORT, files: Record<string, string> = {}) => {
  const app = memoryCodemodApp({ 'biome.json': BIOME, [PAGE]: `${head}${body}`, ...files });
  return { app, result: await codemod.run(app) };
};

describe('codemod · solid-2-effect-split', () => {
  test('is a codemod of the 32.0.0 hop, first carried by 33.1.0', () => {
    expect(codemod.id).toBe('solid-2-effect-split');
    expect(codemod.since).toBe('32.0.0');
    expect(codemod.shippedIn).toBe('33.1.0');
  });

  test('one sink around one read splits into compute and apply, once', async () => {
    const { app, result } = await run(
      'export function Search() {\n  createEffect(() => save(KEY, query()));\n}\n',
    );
    expect(result).toEqual({ changed: [PAGE], skipped: [] });
    expect(app.files[PAGE]).toBe(
      `${IMPORT}export function Search() {\n  createEffect(\n    () => query(),\n    (value) => save(KEY, value),\n  );\n}\n`,
    );
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a block holding only the sink, and a props read, split the same way', async () => {
    const { app } = await run(
      'export function S(props) {\n  createEffect(() => {\n    paint(props.title);\n  });\n}\n',
    );
    expect(app.files[PAGE]).toContain(
      '  createEffect(\n    () => props.title,\n    (value) => paint(value),\n  );\n',
    );
  });

  test('the debounce: the read computes, the timer applies, onCleanup becomes the return', async () => {
    const { app, result } = await run(
      [
        'export function Search() {',
        '  createEffect(() => {',
        '    const q = query();',
        '    const id = setTimeout(() => {',
        '      search(q);',
        '    }, 300);',
        '    onCleanup(() => clearTimeout(id));',
        '  });',
        '}',
        '',
      ].join('\n'),
    );
    expect(result).toEqual({ changed: [PAGE], skipped: [] });
    expect(app.files[PAGE]).toBe(
      [
        "import { createEffect, createSignal } from 'solid-js';",
        '',
        'export function Search() {',
        '  createEffect(',
        '    () => query(),',
        '    (q) => {',
        '      const id = setTimeout(() => {',
        '        search(q);',
        '      }, 300);',
        '      return () => clearTimeout(id);',
        '    },',
        '  );',
        '}',
        '',
      ].join('\n'),
    );
  });

  test('onCleanup still called elsewhere keeps its import', async () => {
    const { app } = await run(
      [
        'export function Search() {',
        '  onCleanup(stop);',
        '  createEffect(() => {',
        '    const q = query();',
        '    setTimeout(() => search(q), 300);',
        '  });',
        '}',
        '',
      ].join('\n'),
    );
    expect(app.files[PAGE]).toStartWith(IMPORT);
    expect(app.files[PAGE]).toContain(
      '    (q) => {\n      setTimeout(() => search(q), 300);\n    },\n',
    );
  });

  test('a read inside a deferred callback was never tracked: reported, not split', async () => {
    const body = 'createEffect(() => setTimeout(() => persist(view()), 200));\n';
    const { app, result } = await run(body);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skip) => skip.path)).toEqual([PAGE]);
    expect(result.skipped[0]?.reason).toContain('line 3');
    expect(app.files[PAGE]).toBe(`${IMPORT}${body}`);
  });

  test('every shape it cannot prove is reported at its line and left exactly as written', async () => {
    const cases = [
      'createEffect(() => {\n  paint(view());\n  log(view());\n});\n',
      'createEffect(() => paint(view(), other()));\n',
      'createEffect(effect);\n',
      'createEffect(() => paint());\n',
      'createEffect(() => paint(view(1)));\n',
      'createEffect(() => sink[0](view()));\n',
      'createEffect((x) => paint(view()));\n',
      'createEffect(() => paint(value, view()));\n',
      'createEffect(() => {\n  const q = query();\n  search(q);\n});\n',
      'const stop = createEffect(() => paint(view()));\n',
      // Review #1811: each shape below would change what runs, or not parse, once split.
      'let n = 0;\ncreateEffect(() => paint(n, read()));\nn = 1;\n',
      // Round 2: the sink a read can reassign, and a named value that may be an initial value.
      'let paint = first;\ncreateEffect(() => paint(read()));\npaint = second;\n',
      'const initial = 0;\ncreateEffect((prev) => prev + 1, initial);\n',
      'createEffect(() => v(), imported);\n',
      // Round 3: a method looked up after the read, and a two-argument call Solid 1 also reads.
      'createEffect(() => sink.paint(read()));\n',
      'createEffect(() => localStorage.setItem(KEY, query()));\n',
      'createEffect((prev) => prev(), () => 1);\n',
      'const compute = () => v();\ncreateEffect(compute, (v) => paint(v));\n',
      'createEffect(() => {\n  const q = query();\n  setTimeout(() => search(q), 1);\n  onCleanup(...([stop] as const));\n});\n',
      'createEffect(() => paint(view()), undefined);\n',
      'createEffect(() => paint(view()), 0);\n',
      'createEffect(function run() {\n  paint(run.name);\n});\n',
      'createEffect(function () {\n  paint(this.view());\n});\n',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the input is source text
      'createEffect(() => {\n  const q = query();\n  setTimeout(() => log(`a\n  b${q}`), 1);\n});\n',
      `createEffect(() => paint(${'x'.repeat(100)}()));\n`,
    ];
    for (const body of cases) {
      const { app, result } = await run(body);
      expect([body, result.changed]).toEqual([body, []]);
      expect([body, result.skipped.map((skip) => skip.path)]).toEqual([body, [PAGE]]);
      expect(app.files[PAGE]).toBe(`${IMPORT}${body}`);
    }
  });

  test("Solid 2's own two-function form, and a createEffect not Solid's, are not touched", async () => {
    const twoArg = 'createEffect(\n  () => view(),\n  (v) => paint(v),\n);\n';
    expect((await run(twoArg)).result).toEqual({ changed: [], skipped: [] });
    const local = 'const createEffect = (f) => f();\ncreateEffect(() => paint(view()));\n';
    expect((await run(local, '')).result).toEqual({ changed: [], skipped: [] });
  });

  test('a read before the plain values still splits; a named apply is Solid 2 already', async () => {
    expect((await run('createEffect(() => paint(read(), n));\n')).app.files[PAGE]).toContain(
      '(value) => paint(value, n),',
    );
    const named = 'const apply = (v) => paint(v);\nfunction twice(v) {}\n';
    expect((await run(`${named}createEffect(() => v(), apply);\n`)).result).toEqual({
      changed: [],
      skipped: [],
    });
    expect((await run(`${named}createEffect(() => v(), twice);\n`)).result).toEqual({
      changed: [],
      skipped: [],
    });
  });

  test('a parameter that shadows the import is left byte-identical', async () => {
    const shadowed = 'export function f(createEffect) {\n  createEffect(() => paint(view()));\n}\n';
    const { app, result } = await run(`${shadowed}createEffect(() => paint(view()));\n`);
    expect(result).toEqual({ changed: [PAGE], skipped: [] });
    expect(app.files[PAGE]).toStartWith(`${IMPORT}${shadowed}createEffect(\n`);
  });

  test('onCleanup still read by a moved timer keeps its import', async () => {
    const { app, result } = await run(
      'createEffect(() => {\n  const q = query();\n  setTimeout(() => use(onCleanup, q), 1);\n  onCleanup(stop);\n});\n',
    );
    expect(result.changed).toEqual([PAGE]);
    expect(app.files[PAGE]).toStartWith(IMPORT);
    expect(app.files[PAGE]).toContain('    return stop;\n');
  });

  test('an import a comment splits is never reprinted: the debounce is listed instead', async () => {
    const head = "import { createEffect, onCleanup } /* } */ from 'solid-js';\n\n";
    const body =
      'createEffect(() => {\n  const q = query();\n  setTimeout(() => go(q), 1);\n  onCleanup(stop);\n});\n';
    const { app, result } = await run(body, head);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain('onCleanup');
    expect(app.files[PAGE]).toBe(`${head}${body}`);
  });

  test('an unparseable file is reported, never guessed', async () => {
    const body = 'createEffect(() => paint(view())\n';
    const { app, result } = await run(body);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain('could not parse');
    expect(app.files[PAGE]).toBe(`${IMPORT}${body}`);
  });

  test('a tab-indented app gets tabs', async () => {
    const { app } = await run('createEffect(() => paint(view()));\n', IMPORT, {
      'biome.json': '{}',
    });
    expect(app.files[PAGE]).toContain(
      'createEffect(\n\t() => view(),\n\t(value) => paint(value),\n);\n',
    );
  });
});
