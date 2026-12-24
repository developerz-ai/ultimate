// Solid 2 has no one-function createEffect. The two shapes whose split is mechanical — one sink
// call around one read, and the debounce (a read, a setTimeout, its onCleanup) — become the
// compute/apply form Biome prints; every other one-function effect is reported and left as written.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod } from './solid-2-effect-split';

const PAGE = 'apps/web/app/search/search.tsx';
const BIOME = JSON.stringify({ formatter: { indentStyle: 'space', lineWidth: 100 } });
const IMPORT = "import { createEffect, createSignal, onCleanup } from 'solid-js';\n\n";
/** The signal each effect here reads, made above it as an island makes one. */
const QUERY = "const [query, setQuery] = createSignal('');\n";
const VIEW = 'const [view, setView] = createSignal(0);\n';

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
      `export function Search() {\n  ${QUERY}  createEffect(() => save(KEY, query()));\n}\n`,
    );
    expect(result).toEqual({ changed: [PAGE], skipped: [] });
    // A block, never `(value) => save(KEY, value)`: Solid 2 takes what an apply answers for a cleanup.
    expect(app.files[PAGE]).toBe(
      `${IMPORT}export function Search() {\n  ${QUERY}  createEffect(\n    () => query(),\n    (value) => {\n      save(KEY, value);\n    },\n  );\n}\n`,
    );
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a block holding only the sink, and a props read, split the same way', async () => {
    const { app } = await run(
      'export function S(props) {\n  createEffect(() => {\n    paint(props.title);\n  });\n}\n',
    );
    expect(app.files[PAGE]).toContain(
      '  createEffect(\n    () => props.title,\n    (value) => {\n      paint(value);\n    },\n  );\n',
    );
  });

  test('the debounce: the read computes, the timer applies, onCleanup becomes the return', async () => {
    const { app, result } = await run(
      [
        'export function Search({ query }) {',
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
        'export function Search({ query }) {',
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
        'export function Search({ query }) {',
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

  // Solid 1 ran the read after the render, in the browser; a compute runs as the effect is made, and
  // on the server too, so each read here would throw or see nothing there.
  test('a read that is not there yet at creation is reported with why, never moved', async () => {
    const cases: readonly (readonly [body: string, why: string])[] = [
      ['let el;\ncreateEffect(() => measure(el.offsetWidth));\n', '`el`, which may be set later'],
      ['let el;\ncreateEffect(() => measure(el!.offsetWidth));\n', 'may not be set yet'],
      [
        'let el;\nconst width = () => el?.offsetWidth ?? 0;\ncreateEffect(() => measure(width()));\n',
        '`el`, which may be set later',
      ],
      [
        'let el;\nconst box = () => el;\nconst width = () => box().offsetWidth;\ncreateEffect(() => measure(width()));\n',
        '`el`, which may be set later',
      ],
      ['createEffect(() => measure(window.innerWidth));\n', 'the global `window`'],
      [
        'const width = () => window.innerWidth;\ncreateEffect(() => measure(width()));\n',
        'the global `window`',
      ],
      ['createEffect(() => paint(state.title));\nconst state = {};\n', 'declared below it'],
      [
        'const title = () => state.title;\ncreateEffect(() => paint(title()));\nconst state = {};\n',
        'declared below it',
      ],
      [
        "import { savedTheme } from './theme';\ncreateEffect(() => paint(savedTheme()));\n",
        '`savedTheme`, whose body is in another file',
      ],
      [
        'createEffect(() => {\n  const w = window.innerWidth;\n  setTimeout(() => go(w), 1);\n});\n',
        'the global `window`',
      ],
    ];
    for (const [body, why] of cases) {
      const { app, result } = await run(body);
      expect([body, result.changed]).toEqual([body, []]);
      expect(result.skipped.map((skip) => skip.path)).toEqual([PAGE]);
      expect(result.skipped[0]?.reason).toContain(why);
      expect(app.files[PAGE]).toBe(`${IMPORT}${body}`);
    }
  });

  test('a read of a parameter, a signal, or a function over them still splits', async () => {
    const reads = [
      ['function S(props) {\n', 'props.user.name'],
      ['const [n, setN] = createSignal(0);\n{\n', 'n()'],
      [
        'const [n] = createSignal(0);\nconst twice = () => {\n  let sum = 0;\n  sum += n();\n  return Math.max(sum, 0);\n};\n{\n',
        'twice()',
      ],
      [
        'function S({ rows }) {\n  const live = () => rows().filter((row) => row.live as boolean);\n',
        'live()',
      ],
      ["import { state } from './state';\n{\n", 'state.title'],
    ] as const;
    for (const [head, read] of reads) {
      const { app, result } = await run(`${head}  createEffect(() => paint(${read}));\n}\n`);
      expect([read, result]).toEqual([read, { changed: [PAGE], skipped: [] }]);
      expect(app.files[PAGE]).toContain(
        `    () => ${read},\n    (value) => {\n      paint(value);\n`,
      );
    }
  });

  // Babel counts an import binding as reassigned, so an imported sink was once always refused.
  test('an imported sink splits: no import is ever reassigned', async () => {
    const { result } = await run(
      `import { save } from './store';\n${VIEW}createEffect(() => save(view()));\n`,
    );
    expect(result).toEqual({ changed: [PAGE], skipped: [] });
  });

  test('a comment the split would drop leaves the effect whole; one that moves with it is kept', async () => {
    const lost = [
      `${QUERY}createEffect(() => {\n  // why: the API is rate limited\n  const q = query();\n  setTimeout(() => go(q), 300);\n});\n`,
      `${QUERY}createEffect(() => {\n  const q = query();\n  setTimeout(() => go(q), 300); // the pause\n});\n`,
      `${VIEW}createEffect(() => {\n  // biome-ignore lint/a/b: c\n  paint(view());\n});\n`,
      `${VIEW}createEffect(/* once */ () => paint(view()));\n`,
    ];
    for (const body of lost) {
      const { app, result } = await run(body);
      expect([body, result.changed]).toEqual([body, []]);
      expect(result.skipped[0]?.reason).toContain('a comment');
      expect(app.files[PAGE]).toBe(`${IMPORT}${body}`);
    }
    const kept = `${QUERY}createEffect(() => {\n  const q = query();\n  setTimeout(() => {\n    // the pause\n    go(q);\n  }, 300);\n});\n`;
    const { app, result } = await run(kept);
    expect(result.changed).toEqual([PAGE]);
    expect(app.files[PAGE]).toContain('      // the pause\n      go(q);\n');
  });

  // What this codemod wrote until it learned what an apply answers for, still in an app that ran it.
  test('an apply answering a signal setter gains a block; a sink of any other kind is left', async () => {
    const broken = `${QUERY}${VIEW}createEffect(\n  () => query(),\n  (value) => setView(value),\n);\n`;
    const { app, result } = await run(broken);
    expect(result).toEqual({ changed: [PAGE], skipped: [] });
    expect(app.files[PAGE]).toBe(
      `${IMPORT}${QUERY}${VIEW}createEffect(\n  () => query(),\n  (value) => {\n    setView(value);\n  },\n);\n`,
    );
    expect((await codemod.run(app)).changed).toEqual([]);
    // `bind` may answer its disposer, which a block would drop.
    const own = `${QUERY}createEffect(\n  () => query(),\n  (value) => bind(value),\n);\n`;
    expect((await run(own)).result).toEqual({ changed: [], skipped: [] });
  });

  test('every shape it cannot prove is reported at its line and left exactly as written', async () => {
    // Every read here is a signal's, so each case is refused for its own reason and no other.
    const reads = ['view', 'other', 'query', 'read', 'v']
      .map((name) => `const [${name}] = createSignal(0);\n`)
      .join('');
    const NEITHER = 'neither one sink call nor the debounce';
    const AMBIGUOUS = 'does not take exactly one read';
    const NOT_INLINE = 'not an inline arrow function';
    const INITIAL = 'an initial value';
    const NOT_A_NAME = 'not a plain name';
    const cases: readonly (readonly [body: string, why: string])[] = [
      ['createEffect(() => {\n  paint(view());\n  log(view());\n});\n', NEITHER],
      ['createEffect(() => paint(view(), other()));\n', AMBIGUOUS],
      ['createEffect(effect);\n', NOT_INLINE],
      ['createEffect(() => paint());\n', AMBIGUOUS],
      ['createEffect(() => paint(view(1)));\n', AMBIGUOUS],
      ['createEffect(() => sink[0](view()));\n', NOT_A_NAME],
      ['createEffect((x) => paint(view()));\n', NOT_INLINE],
      ['createEffect(() => paint(value, view()));\n', 'already names `value`'],
      ['createEffect(() => {\n  const q = query();\n  search(q);\n});\n', NEITHER],
      ['const stop = createEffect(() => paint(view()));\n', 'not a statement of its own'],
      ['createEffect(() =>\n  paint(\n    view(),\n  ),\n);\n', 'spans lines'],
      // Review #1811: each shape below would change what runs, or not parse, once split.
      ['let n = 0;\ncreateEffect(() => paint(n, read()));\nn = 1;\n', 'passed before its read'],
      // Round 2: the sink a read can reassign, and a named value that may be an initial value.
      [
        'let paint = first;\ncreateEffect(() => paint(read()));\npaint = second;\n',
        'a name the file reassigns',
      ],
      ['const initial = 0;\ncreateEffect((prev) => prev + 1, initial);\n', INITIAL],
      ['createEffect(() => v(), imported);\n', INITIAL],
      // Round 3: a method looked up after the read, and a two-argument call Solid 1 also reads.
      ['createEffect(() => sink.paint(read()));\n', NOT_A_NAME],
      ['createEffect(() => localStorage.setItem(KEY, query()));\n', NOT_A_NAME],
      ['createEffect((prev) => prev(), () => 1);\n', INITIAL],
      ['const compute = () => v();\ncreateEffect(compute, (v) => paint(v));\n', INITIAL],
      [
        'createEffect(() => {\n  const q = query();\n  setTimeout(() => search(q), 1);\n  onCleanup(...([stop] as const));\n});\n',
        NEITHER,
      ],
      // The debounce, but for a read the formatter would lay out anew: that is what it says.
      [
        'createEffect(() => {\n  const q = props\n    .query;\n  setTimeout(() => search(q), 1);\n});\n',
        'its read spans lines',
      ],
      ['createEffect(() => paint(view()), undefined);\n', INITIAL],
      ['createEffect(() => paint(view()), 0);\n', INITIAL],
      ['createEffect(function run() {\n  paint(run.name);\n});\n', NOT_INLINE],
      ['createEffect(function () {\n  paint(this.view());\n});\n', NOT_INLINE],
      [
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the input is source text
        'createEffect(() => {\n  const q = query();\n  setTimeout(() => log(`a\n  b${q}`), 1);\n});\n',
        'a string spanning lines',
      ],
      [
        `const [${'x'.repeat(100)}] = createSignal(0);\ncreateEffect(() => paint(${'x'.repeat(100)}()));\n`,
        '100 columns',
      ],
    ];
    for (const [body, why] of cases) {
      const { app, result } = await run(`${reads}${body}`);
      expect([body, result.changed]).toEqual([body, []]);
      expect([body, result.skipped.map((skip) => skip.path)]).toEqual([body, [PAGE]]);
      expect(result.skipped[0]?.reason).toContain(why);
      expect(app.files[PAGE]).toBe(`${IMPORT}${reads}${body}`);
    }
  });

  test("Solid 2's own two-function form, and a createEffect not Solid's, are not touched", async () => {
    const twoArg = 'createEffect(\n  () => view(),\n  (v) => paint(v),\n);\n';
    expect((await run(twoArg)).result).toEqual({ changed: [], skipped: [] });
    const local = 'const createEffect = (f) => f();\ncreateEffect(() => paint(view()));\n';
    expect((await run(local, '')).result).toEqual({ changed: [], skipped: [] });
  });

  test('a read before the plain values still splits; a named apply is Solid 2 already', async () => {
    expect(
      (await run('const [read] = createSignal(0);\ncreateEffect(() => paint(read(), n));\n')).app
        .files[PAGE],
    ).toContain('  (value) => {\n    paint(value, n);\n  },');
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
    const { app, result } = await run(`${shadowed}${VIEW}createEffect(() => paint(view()));\n`);
    expect(result).toEqual({ changed: [PAGE], skipped: [] });
    expect(app.files[PAGE]).toStartWith(`${IMPORT}${shadowed}${VIEW}createEffect(\n`);
  });

  test('onCleanup still read by a moved timer keeps its import', async () => {
    const { app, result } = await run(
      `${QUERY}createEffect(() => {\n  const q = query();\n  setTimeout(() => use(onCleanup, q), 1);\n  onCleanup(stop);\n});\n`,
    );
    expect(result.changed).toEqual([PAGE]);
    expect(app.files[PAGE]).toStartWith(IMPORT);
    expect(app.files[PAGE]).toContain('    return stop;\n');
  });

  test('an import a comment splits is never reprinted: the debounce is listed instead', async () => {
    const head = "import { createEffect, onCleanup } /* } */ from 'solid-js';\n\n";
    const body = `${QUERY}createEffect(() => {\n  const q = query();\n  setTimeout(() => go(q), 1);\n  onCleanup(stop);\n});\n`;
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
    const { app } = await run(`${VIEW}createEffect(() => paint(view()));\n`, IMPORT, {
      'biome.json': '{}',
    });
    expect(app.files[PAGE]).toContain(
      'createEffect(\n\t() => view(),\n\t(value) => {\n\t\tpaint(value);\n\t},\n);\n',
    );
  });
});
