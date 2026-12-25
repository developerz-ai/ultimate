// Which apps are served the page boot with the outbox. Asked of real island builds: what decides is
// the code a browser gets, so a hook a package calls for an island counts as the island's own.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: `node:` by necessity — Bun ships no recursive delete, and a fixture root may not exist.
import { rm } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import { buildIslands } from './island-bundle';
import { clearIslandChunkCache } from './island-identity';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'queues'));
const REALTIME = join(import.meta.dir, '..', '..', 'realtime', 'src');

const write = (file: string, source: string): Promise<number> =>
  Bun.write(join(ROOT, file), source);

beforeEach(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
  await write('package.json', JSON.stringify({ name: 'queues-fixture' }));
});

afterEach(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
});

/** An app of one island that takes `names` off the barrel, asked whether it queues. */
async function queues(names: readonly string[], persists = false): Promise<boolean> {
  await write(
    'apps/web/app/one.island.tsx',
    `import { ${names.join(', ')} } from '@ultimat3/realtime';\nexport const mount = () => [${names.join(', ')}];\n`,
  );
  return (await buildIslands(ROOT, { reuse: false, persists: async () => persists })).queuesWrites;
}

describe('an app queues writes', () => {
  // Written out: read from the list under test, a name taken off it would take its case along.
  test.each(['useMutation', 'useOutbox', 'useRefusedWrites', 'pageOutbox'])(
    'with %s in an island',
    async (name) => {
      expect(await queues([name])).toBe(true);
    },
  );

  // A root of its own: Bun remembers for the process that a directory held no `node_modules`.
  test('with a package that calls the hook for an island', async () => {
    const root = join(ROOT, 'packaged');
    const files = {
      'package.json': JSON.stringify({ name: 'packaged-fixture' }),
      'node_modules/writer/package.json': JSON.stringify({ name: 'writer', exports: './index.ts' }),
      'node_modules/writer/index.ts':
        "import { useMutation } from '@ultimat3/realtime';\nexport const save = () => useMutation({ name: 'save' });\n",
      'apps/web/app/two.island.tsx':
        "import { useChannel } from '@ultimat3/realtime';\nimport { save } from 'writer';\nexport const mount = () => [useChannel, save()];\n",
    };
    for (const [file, source] of Object.entries(files)) await Bun.write(join(root, file), source);
    const bundle = await buildIslands(root, { reuse: false, persists: async () => false });
    expect([...bundle.realtime.values()]).toEqual(['follows']);
    expect(bundle.queuesWrites).toBe(true);
  });
});

// The build must never leave the outbox out where it does not know.
describe('an app whose hook the build cannot name', () => {
  const kept = async (source: string): Promise<boolean> => {
    await write('apps/web/app/one.island.tsx', source);
    return (await buildIslands(ROOT, { reuse: false, persists: async () => false })).queuesWrites;
  };

  test('called through a variable: the bundler takes all of them in', async () => {
    const source =
      "import * as live from '@ultimat3/realtime';\nexport const mount = (_: unknown, p: { hook: 'useMutation' }) => live[p.hook]({ name: 'save' });\n";
    expect(await kept(source)).toBe(true);
    // Nor when the name is put together at run time, and stands nowhere in the app's own text.
    const joined =
      "import * as live from '@ultimat3/realtime';\nexport const mount = (_: unknown, p: { of: string }) => (live as any)['use' + p.of]({ name: 'save' });\n";
    expect(await kept(joined)).toBe(true);
  });

  test('loaded when it is needed: the code is one of the build’s own chunks', async () => {
    await write(
      'apps/web/app/later.ts',
      "import { useMutation } from '@ultimat3/realtime';\nexport const save = () => useMutation({ name: 'save' });\n",
    );
    const source =
      "import { useChannel } from '@ultimat3/realtime';\nexport const mount = async () => [useChannel, (await import('./later')).save()];\n";
    expect(await kept(source)).toBe(true);
    // The hook decides it, not the `import()`: the same island with a chunk that only reads.
    await write(
      'apps/web/app/later.ts',
      "import { useRecord } from '@ultimat3/realtime';\nexport const save = () => useRecord('note', 'n1');\n",
    );
    expect(await kept(source)).toBe(false);
  });

  test.each([
    ['at an address only the page knows', '(p as any).url'],
    ['of another build, on this origin', "'/widgets/' + (p as any).name"],
    ['of another build, elsewhere', "'https://widgets.example/note.js'"],
  ])('in code %s', async (_where, target) => {
    const source = `import { useChannel } from '@ultimat3/realtime';\nexport const mount = async (_: unknown, p: unknown) => [useChannel, p, await import(${target})];\n`;
    expect(await kept(source)).toBe(true);
  });
});

describe('an app queues nothing', () => {
  test('with no realtime island, whatever its text says', async () => {
    await write('apps/web/app/one.island.tsx', "export const mount = () => 'useMutation';\n");
    expect((await buildIslands(ROOT, { reuse: false })).queuesWrites).toBe(false);
  });

  test.each([false, true])(
    'with islands that only read (persisting records: %p)',
    async (persists) => {
      const reads = ['useChannel', 'useConnection', 'usePresence', 'useQuery', 'useRecord'];
      const more = ['useRecords', 'useRecordChanges', 'useMutationQueue'];
      expect(await queues([...reads, ...more], persists)).toBe(false);
    },
  );
});

// A hook added later that looks for the outbox joins `OUTBOX_HOOKS`, or its pages find none.
test('only those hooks look for the page outbox', async () => {
  const looking: string[] = [];
  for await (const file of new Bun.Glob('*.ts').scan({ cwd: REALTIME })) {
    if (file.includes('.test.') || file === 'outbox-slot.ts') continue;
    const source = await Bun.file(join(REALTIME, file)).text();
    if (/\bpeekOutbox\b/.test(source)) looking.push(file);
  }
  expect(looking.sort()).toEqual(['use-mutation.ts', 'use-outbox.ts']);
});
