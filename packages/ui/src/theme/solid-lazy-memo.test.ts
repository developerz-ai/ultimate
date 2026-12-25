// The Solid defect behind #1846, held at the installed version: a lazy memo with an owner is hidden
// while its component stays, a cleanup owned inside it reads it again, and the next teardown never
// returns. `As of 2026-12-24` it is in 2.0.5 (the pin) and in 2.0.6 (the newest). The loop is in
// `@solidjs/signals`: disposing the memo runs its children's cleanups before it leaves its owner's
// list, and the read links it into that list a second time.
//
// Each case is a child with a deadline, so the loop is a verdict here and never a hung suite.

import { describe, expect, test } from 'bun:test';

const REPO = Bun.fileURLToPath(new URL('../../../../', import.meta.url));
/** What the child writes the moment before it tears down: the loop's clock starts there. */
const BEFORE_TEARDOWN = 'tearing down';
const START_DEADLINE_MS = 30_000;
/** A teardown takes under a millisecond, so one still running after this is not slow. */
const LOOP_MS = 3_000;

type Teardown = 'finishes' | 'loops';

/**
 * `kept` is an expression for something shown, hidden while its owner stays, then torn down with
 * it. `inside(read)` makes what an app puts in it: an effect whose cleanup calls `read`.
 */
async function teardownOf(kept: string, boundMs: number): Promise<Teardown> {
  const script = `
    import { writeSync } from 'node:fs';
    import * as solid from 'solid-js';
    import { installRenderLoader } from './packages/render/src/module-loader';
    import { setSolidRuntime } from './packages/ui/src/theme/runtime-slot';
    const { children, createComponent, createContext, createEffect, createRenderEffect } = solid;
    const { createRoot, createSignal, flush } = solid;
    installRenderLoader();
    setSolidRuntime(solid);
    const { UiProvider } = await import('./packages/ui/src/theme/provider');
    const { useUi } = await import('./packages/ui/src/theme/context');
    const inside = (read) => {
      createEffect(() => {}, () => () => void read());
      return 'content';
    };
    // The render loader leaves an element as { type, props }; an island's compiler makes this call.
    const rendered = (node) => createComponent(node.type, node.props);
    const [shown, setShown] = createSignal(true);
    const seen = [];
    const dispose = createRoot((dispose) => {
      const kept = ${kept};
      createRenderEffect(() => (shown() ? kept() : 'hidden'), (value) => void seen.push(value));
      return dispose;
    });
    flush();
    setShown(false);
    flush();
    if (seen.join() !== 'content,hidden') throw new TypeError('never shown and hidden: ' + seen);
    writeSync(1, '${BEFORE_TEARDOWN}');
    dispose();
    flush();
  `;
  const child = Bun.spawn([process.execPath, '--conditions=browser', '-e', script], {
    cwd: REPO,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: START_DEADLINE_MS,
    killSignal: 'SIGKILL',
  });
  const stderr = new Response(child.stderr).text();
  const { value } = await child.stdout.getReader().read();
  const reached = value === undefined ? '' : new TextDecoder().decode(value);
  expect(reached, reached === '' ? await stderr : '').toBe(BEFORE_TEARDOWN);
  // real-clock: another process's time, and the loop has no event to await.
  const ended = await Promise.race([child.exited, Bun.sleep(boundMs)]);
  child.kill('SIGKILL');
  await child.exited;
  if (ended === undefined) return 'loops';
  expect(ended, await stderr).toBe(0);
  return 'finishes';
}

const { version } = (await Bun.file(
  Bun.resolveSync('solid-js/package.json', import.meta.dir),
).json()) as { version: string };

const FIXED =
  `solid-js ${version} ends this teardown, so upstream fixed #1846. Raise solid-js and ` +
  '@solidjs/web in the root package.json to the fixed version, @solidjs/signals with them in ' +
  "bun.lock, delete the Known-Gaps row, then expect 'finishes' here";

test(
  'known gap: a cleanup inside children() that reads it hangs the tab at the next teardown',
  async () => {
    const kept = 'children(() => () => inside(() => kept()))';
    expect(await teardownOf(kept, LOOP_MS), FIXED).toBe('loops');
  },
  START_DEADLINE_MS + 2 * LOOP_MS,
);

test(
  'known gap: so does one inside a context provider its component keeps',
  async () => {
    const kept =
      'createComponent(createContext(0), { value: 1, children: () => inside(() => kept()) })';
    expect(await teardownOf(kept, LOOP_MS), FIXED).toBe('loops');
  },
  START_DEADLINE_MS + 2 * LOOP_MS,
);

// The same child and the same shape without the read: what the two verdicts are measured against.
test(
  'the same memo with a cleanup that reads something else finishes',
  async () => {
    const kept = 'children(() => () => inside(() => shown()))';
    expect(await teardownOf(kept, START_DEADLINE_MS)).toBe('finishes');
  },
  2 * START_DEADLINE_MS,
);

describe('no component of this package reaches it', () => {
  // Every component takes Solid from the adapter, and of its ten functions only `createContext`
  // makes a lazy memo: `createMemo` there takes no options, and `children` is not one of the ten.
  test('Solid is a type here: no shipped module imports a value of it', async () => {
    const root = Bun.fileURLToPath(new URL('../', import.meta.url));
    const shipped = (await Array.fromAsync(new Bun.Glob('**/*.{ts,tsx}').scan(root))).filter(
      (path) => !/\.test\.tsx?$|-fixture\.tsx?$/.test(path),
    );
    const loaders = {
      ts: new Bun.Transpiler({ loader: 'ts' }),
      tsx: new Bun.Transpiler({ loader: 'tsx' }),
    };
    const reaching: string[] = [];
    for (const path of shipped) {
      const source = await Bun.file(`${root}${path}`).text();
      const { imports } = loaders[path.endsWith('.tsx') ? 'tsx' : 'ts'].scan(source);
      if (imports.some((one) => /^(?:solid-js|@solidjs\/)/.test(one.path))) reaching.push(path);
    }
    expect(shipped.length).toBeGreaterThan(100);
    expect(reaching).toEqual([]);
  });

  // `UiProvider` is the one that makes a lazy memo. It gives it to its caller and to nobody inside,
  // so what is in it can only read the context, never the memo.
  test(
    'a UiProvider kept, hidden and torn down finishes, its content reading the context',
    async () => {
      const props =
        "{ locale: 'ro', children: () => { const ui = useUi(); return inside(() => ui.locale); } }";
      expect(await teardownOf(`rendered(UiProvider(${props}))`, START_DEADLINE_MS)).toBe(
        'finishes',
      );
    },
    2 * START_DEADLINE_MS,
  );
});
