// `x doctor` over an app with a module that throws at import. Its table reads as dropped, so it
// answered `X_DB_DRIFT` with `x db gen "describe the change"`, and never the module (33.2.0): the
// command `x dev`'s own failure sent the reader to. The load finding is the whole report now.

import { afterAll, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { REQUIRED_BUN } from './app-root';
import { probeFor } from './doctor-probe';
import { exec } from './exec';
import { MIGRATIONS_DIR } from './migrations';

// Under this package's ignored `.x/fixtures/`: the fixture's `@ultimat3/*` imports resolve there.
const trees = tempTrees({ inPackage: join(import.meta.dir, '..') });
afterAll(() => trees.dispose());

const ENTITY = `import { entity, text, uuid } from '@ultimat3/entity';
export const rooms = entity('doctor_probe_rooms', {
  columns: { id: uuid().primaryKey(), name: text({ max: 80 }) },
});
`;
const BIN = join(import.meta.dir, 'bin.ts');

test('a module that does not load is reported, with its line, and drift is not guessed', async () => {
  const root = trees.make('doctor-probe-');
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'probe' };\n");
  await Bun.write(join(root, 'packages/db/src/index.ts'), 'export const db = {};\n');
  const module = 'apps/web/app/room/entity.ts';
  await Bun.write(join(root, module), ENTITY);
  // In its own process: this one must import the module for the first time once it is broken.
  const made = await exec(['bun', BIN, 'db', 'gen', 'rooms', '--json'], { cwd: root });
  expect(made.stdout).toContain('"ok":true');
  expect([...new Bun.Glob('*.sql').scanSync(join(root, MIGRATIONS_DIR))]).toHaveLength(1);

  // Above the declaration, so the throw comes before `entity()` registers the table.
  const [first, ...others] = ENTITY.split('\n');
  const broken = [first, 'export const n = (undefined as any).length;', ...others].join('\n');
  await Bun.write(join(root, module), broken);
  const probe = probeFor(root, REQUIRED_BUN, 3000);
  expect(await probe.drift()).toEqual([]);
  const [finding, ...rest] = await probe.snapshots();
  expect(rest).toEqual([]);
  expect(finding?.code).toBe('X_APP_MODULE_LOAD_FAILED');
  expect(finding?.at).toStartWith(`${module}:2:`);
}, 60_000);
