// The first `.enqueue()` an author writes, RUN: a generated slice on a real disk, one enqueue added
// where an author adds it, then the slice's own generated tests under `bun test`. They were red on
// X_DRIVER_UNAVAILABLE, for a line that works in `x dev`; reading the emitted text proves nothing.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp or recursive remove — a throwaway app root is node:fs's.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path API — nothing native joins a path.
import { join } from 'node:path';
import { generate } from '../cmd-generate';
import { exec } from '../exec';
import { type ExerciseEntry, editExerciseFile } from '../exercise-entry-edit';
import { linkOnce } from '../link-fixture';
import { camel, type GeneratedFile } from './naming';
import { QUEUE_INSTALLED } from './test-queue';

const SLICE = 'apps/web/app/invoice';
const JOB = 'import { reindexInvoice } from';
/**
 * Ahead of the row's lookup, where an action takes an id: the contract draws ids no row has, so its
 * runs end at the lookup, and an enqueue below one was reached by the unit test alone.
 */
const ENQUEUE_FIRST = 'await reindexInvoice.enqueue({ id: input.id, orgId: input.orgId });\n    ';
const NOT_WRITTEN = /throw new NotImplementedError\(\{[\s\S]*?\}\);/;
const WRITTEN = [
  ['action', 'ship-invoice'],
  ['mutator', 'rename-invoice'],
] as const;

/** Every suite the cases below run over an enqueue. */
const EXERCISED = [
  'actions/create-invoice.test.ts',
  'actions/create-invoice.contract.test.ts',
  'actions/archive-invoice.test.ts',
  'actions/archive-invoice.contract.test.ts',
  'service.test.ts',
  'actions/ship-invoice.test.ts',
  'actions/ship-invoice.contract.test.ts',
  'actions/rename-invoice.test.ts',
  'actions/rename-invoice.contract.test.ts',
] as const;

let root = '';

const write = (path: string, text: string): Promise<number> => Bun.write(join(root, path), text);
const read = (path: string): Promise<string> => Bun.file(join(root, path)).text();

const edit = async (path: string, from: string | RegExp, to: string): Promise<void> => {
  const source = await read(path);
  expect(source).toMatch(from);
  await write(
    path,
    source.replace(from, () => to),
  );
};

/** A contract test's file carries its entry; every other file has none. */
type ExercisedFile = GeneratedFile & { readonly exercise?: ExerciseEntry };

/** Lands the files, and hands each contract test the entry `x g` would have given it. */
const land = async (files: readonly GeneratedFile[]): Promise<void> => {
  for (const file of files) {
    if (typeof file.contents === 'string') await write(file.path, file.contents);
  }
  const entries = (files as readonly ExercisedFile[]).flatMap((file) =>
    file.exercise === undefined ? [] : [file.exercise],
  );
  const exercise = 'apps/web/exercise.ts';
  const before = (await Bun.file(join(root, exercise)).exists()) ? await read(exercise) : undefined;
  const edited = editExerciseFile(before, entries);
  if (edited.kind === 'refused') return expect.unreachable('the exercise file was refused');
  await write(exercise, edited.source);
};

/** The named generated tests, run the way the app's own steps run them. */
const suites = async (...paths: readonly string[]): Promise<string> => {
  const files = paths.map((path) => `./${SLICE}/${path}`);
  const result = await exec(['bun', 'test', ...files], { cwd: root });
  return result.ok ? 'green' : `${result.stdout}\n${result.stderr}`;
};

/** Both the positive and negative controls need the same authored enqueue calls. */
async function writeEnqueues(): Promise<void> {
  const create = `${SLICE}/actions/create-invoice.ts`;
  await edit(
    create,
    "import * as service from '../service';",
    `${JOB} '../jobs/reindex-invoice';\nimport * as service from '../service';`,
  );
  await edit(
    create,
    'return service.create({ ...input, orgId: orgOf(ctx.actor) });',
    `const orgId = orgOf(ctx.actor);
    const row = await service.create({ ...input, orgId });
    await reindexInvoice.enqueue({ id: row.id, orgId });
    return row;`,
  );
  const archive = `${SLICE}/actions/archive-invoice.ts`;
  await edit(
    archive,
    "import * as service from '../service';",
    `${JOB} '../jobs/reindex-invoice';\nimport * as service from '../service';`,
  );
  await edit(
    archive,
    'return service.archive(input.id, ctx.now());',
    `${ENQUEUE_FIRST}return service.archive(input.id, ctx.now());`,
  );

  const service = `${SLICE}/service.ts`;
  await edit(
    service,
    "import * as repo from './repo';",
    `${JOB} './jobs/reindex-invoice';\nimport * as repo from './repo';`,
  );
  await edit(
    service,
    'return repo.insert(input);',
    `const row = await repo.insert(input);
  await reindexInvoice.enqueue({ id: row.id, orgId: row.orgId });
  return row;`,
  );

  for (const [, name] of WRITTEN) {
    const source = `${SLICE}/actions/${name}.ts`;
    await edit(source, 'const row = ', `${ENQUEUE_FIRST}const row = `);
    await edit(source, NOT_WRITTEN, 'return row;');
    await edit(
      source,
      "import * as repo from '../repo';",
      `${JOB} '../jobs/reindex-invoice';\nimport * as repo from '../repo';`,
    );
    // The unwritten-body assertion and the entry's `off` line must go so both suites reach enqueue.
    await edit(
      `${SLICE}/actions/${name}.test.ts`,
      "expect(refused).toBeUltimateError('X_NOT_IMPLEMENTED');",
      'expect(refused).toMatchObject({ id: row.id });',
    );
    const entry = `  ${camel(name)}: {`;
    await edit(
      'apps/web/exercise.ts',
      new RegExp(`${entry}\\n {4}off: 'no body yet[^\\n]*`),
      entry,
    );
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'x-test-queue-'));
  // What `bun install` would have linked: this package's own `@ultimat3/*` workspace links.
  await mkdir(join(root, 'node_modules'), { recursive: true });
  const framework = join(import.meta.dir, '..', '..', 'node_modules', '@ultimat3');
  linkOnce(framework, join(root, 'node_modules', '@ultimat3'));
  await write('bunfig.toml', '[test]\npreload = ["@ultimat3/testing/preload"]\n');
  await write(
    'db.ts',
    `import { database, memoryDriver } from '@ultimat3/entity';
import { invoice } from './${SLICE}/entity';

export const driver = memoryDriver();
export const db = database({ invoices: invoice }, { driver });
`,
  );
  const dbModule = join(root, 'db.ts');
  const slice = generate({ kind: 'resource', name: 'invoice', dbModule });
  await land(slice);
  const emitted = (name: string) =>
    String(slice.find((file) => file.path === `${SLICE}/${name}.ts`)?.contents);
  const on = {
    feature: 'invoice',
    dbModule,
    sliceEntity: emitted('entity'),
    sliceRepo: emitted('repo'),
    sliceErrors: emitted('errors'),
    slicePolicy: emitted('policy'),
  };
  for (const [kind, name] of WRITTEN) {
    await land(generate({ kind, name, ...on }));
  }
  await writeEnqueues();
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('unit · the first enqueue leaves the generated tests green', () => {
  test('in the create and the archive action', async () => {
    const actions = ['create-invoice', 'archive-invoice'].flatMap((name) => [
      `actions/${name}.test.ts`,
      `actions/${name}.contract.test.ts`,
    ]);
    expect(await suites(...actions)).toBe('green');
  }, 60_000);

  test('in the service, which its own test calls with no action around it', async () => {
    expect(await suites('service.test.ts')).toBe('green');
  }, 60_000);

  for (const [kind, name] of WRITTEN) {
    test(`as the work of a written ${kind}`, async () => {
      expect(await suites(`actions/${name}.test.ts`, `actions/${name}.contract.test.ts`)).toBe(
        'green',
      );
    }, 60_000);
  }

  // One at a time, the queue put back after each: every suite above reaches the enqueue it was given.
  test.each(EXERCISED)(
    'and without the queue %s is red',
    async (path) => {
      const file = `${SLICE}/${path}`;
      const written = await read(file);
      expect(written).toContain(QUEUE_INSTALLED);
      try {
        await write(file, written.replace(QUEUE_INSTALLED, ''));
        expect(await suites(path)).toContain('X_DRIVER_UNAVAILABLE');
      } finally {
        await write(file, written);
      }
    },
    60_000,
  );
});
