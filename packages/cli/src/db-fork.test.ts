// The whole forked-chain path at command altitude: two branches' migrations on one disk, the
// refusal from every reader, its printed fix followed as printed, then a real replay and `drift`.
// slow: every reader is a real command on an embedded Postgres of its own, and each step reads what the last one wrote.

import { afterAll, describe, expect, test } from 'bun:test';
// why: `node:fs`/`node:os` — Bun has no temp-directory API; `node:path` — no Bun path joiner.
import { mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { snapshotOf } from '@ultimat3/db';
import { clearRegistry, entity, registeredEntities, uuid } from '@ultimat3/entity';
import { isolateEntityRegistry } from '@ultimat3/testing/registry-isolation';
import { REQUIRED_BUN } from './app-root';
import { dbCommand } from './cmd-db';
import type { CommandContext } from './command';
import { exec } from './exec';
import { withCheckoutLock } from './heavy';
import { CI_RUNNER_ENV, HEAVY_DIR_ENV } from './heavy-env';
import { msg } from './messages';
import { MIGRATIONS_DIR, readMigrations, snapshotFileName, writeSnapshot } from './migrations';
import { flagBool, parseArgs } from './parse';
import { SPECS } from './registry';
import { checkMigrationDrift } from './schema-drift';
import { checkSchemaDump } from './schema-dump-drift';

/** Each `x db gen` here replays the chain on a scratch embedded database. A hang detector. */
const REPLAY_MS = 180_000;

const ctxFor = (
  argv: readonly string[],
  cwd: string,
  env: CommandContext['env'] = {},
): CommandContext => ({
  args: parseArgs(argv, SPECS),
  cwd,
  runner: exec,
  env,
  bunVersion: REQUIRED_BUN,
});

async function appRoot(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'x-db-fork-'));
  await Bun.write(join(dir, 'app.config.ts'), "export const config = { name: 'fixture' };\n");
  await Bun.write(join(dir, 'apps/web/shared/app-name.ts'), "export const APP_NAME = 'fork';\n");
  await Bun.write(join(dir, 'packages/db/src/schema.ts'), 'export const schema = 1;\n');
  return dir;
}

// A skipped suite still evaluates this module: the reset runs at file scope either way.
afterAll(() => {
  clearRegistry();
});

const declare = (...tables: readonly string[]): void => {
  clearRegistry();
  for (const table of tables) entity(table, { columns: { id: uuid().primaryKey() } });
};

const generate = async (root: string, name: string, stamp: string): Promise<void> => {
  const result = await dbCommand.run(ctxFor(['db', 'gen', name], root));
  expect(result.findings ?? []).toEqual([]);
  const id = (result.data as { readonly migration: string }).migration;
  const dir = join(root, MIGRATIONS_DIR);
  for (const suffix of ['.sql', '.snapshot.json', '.hash']) {
    renameSync(join(dir, `${id}${suffix}`), join(dir, `${stamp}${suffix}`));
  }
};

/** Everything under the migrations directory, as bytes: "nothing moved" is this being equal. */
async function filesOf(root: string): Promise<Readonly<Record<string, string>>> {
  const dir = join(root, MIGRATIONS_DIR);
  const entries = await Promise.all(
    readdirSync(dir)
      .sort()
      .map(async (name) => [name, await Bun.file(join(dir, name)).text()] as const),
  );
  return Object.fromEntries(entries);
}

/** One parent, then each branch generated from it alone: what `git merge` leaves on disk. */
async function mergedBranches(root: string): Promise<void> {
  declare('fork_base');
  await generate(root, 'initial', '20260101000001_initial');
  const parent = await filesOf(root);
  declare('fork_base', 'fork_alphas');
  await generate(root, 'create alphas', '20260101000002_create_alphas');
  const left = await filesOf(root);
  for (const name of Object.keys(left)) {
    if (!(name in parent)) rmSync(join(root, MIGRATIONS_DIR, name));
  }
  declare('fork_base', 'fork_betas');
  await generate(root, 'create betas', '20260101000003_create_betas');
  for (const [name, text] of Object.entries(left)) {
    await Bun.write(join(root, MIGRATIONS_DIR, name), text);
  }
  declare('fork_alphas', 'fork_base', 'fork_betas');
}

describe('a forked migration chain', () => {
  test(
    'is refused everywhere, its fix works as printed, and replay and drift end green',
    async () => {
      const restore = isolateEntityRegistry();
      const root = await appRoot();
      try {
        await mergedBranches(root);
        const before = await filesOf(root);

        const [finding, ...others] = await checkMigrationDrift(root);
        expect(others).toEqual([]);
        expect(finding?.code).toBe('X_MIGRATION_FORKED');
        expect(finding?.cause).toContain('table "fork_alphas"');
        const fix = finding?.fix ?? expect.unreachable('the refusal carries a fix');
        expect(fix).not.toContain("'record");
        expect(fix).not.toMatch(/\brm\b/);
        expect(
          await checkSchemaDump(root, {}, async () =>
            expect.unreachable('a forked chain answers once, with no replay behind it'),
          ),
        ).toEqual([]);

        for (const argv of [
          ['db', 'gen', 'record fork_alphas'],
          ['db', 'migrate'],
        ]) {
          const refused = await dbCommand.run(ctxFor(argv, root));
          expect(refused.ok).toBe(false);
          expect(refused.findings?.map((entry) => entry.code)).toEqual(['X_MIGRATION_FORKED']);
        }
        expect(await filesOf(root)).toEqual(before);

        const command = fix.split('#')[0]?.trim() ?? '';
        const argv = command.split(/\s+/).slice(1);
        expect(argv).toEqual(['db', 'gen', '--merge-fork']);
        const merged = await dbCommand.run(ctxFor(argv, root));
        expect(merged.findings ?? []).toEqual([]);
        expect(merged.ok).toBe(true);
        const id = '20260101000003_create_betas';
        expect(merged.data).toMatchObject({ outcome: 'fork-merged', migration: null, newest: id });
        expect(merged.summary).toBe(msg('cli.db.gen.forkMerged', { count: 1, id }));
        // The dump is what a replay of the chain produces, so `written` is the replay succeeding.
        expect((merged.data as { schemaDump: { status: string } }).schemaDump.status).toBe(
          'written',
        );

        const after = await filesOf(root);
        expect(Object.keys(after)).toEqual(Object.keys(before));
        for (const name of Object.keys(before).filter((file) => file.endsWith('.sql'))) {
          expect(after[name]).toBe(before[name] ?? '');
        }
        // Where the newest one stands, and nothing of the schema again.
        const sidecar = `${id}.snapshot.json`;
        const [was, is] = [before[sidecar], after[sidecar]].map((text) => text?.split('\n') ?? []);
        expect(is?.filter((line, at) => line !== was?.[at])).toHaveLength(2);
        expect(await checkMigrationDrift(root)).toEqual([]);
        const again = await dbCommand.run(ctxFor(['db', 'gen'], root));
        expect(again.data).toMatchObject({ outcome: 'unchanged', migration: null, newest: id });
        expect(again.lines).toContain(msg('cli.db.gen.newest', { id }));
        expect(await readMigrations(root)).toHaveLength(3);
      } finally {
        rmSync(root, { recursive: true, force: true });
        restore();
      }
    },
    REPLAY_MS,
  );

  test(
    'an older sidecar edited since is refused, and --merge-fork records it with no SQL changed',
    async () => {
      const restore = isolateEntityRegistry();
      const root = await appRoot();
      const file = (id: string): string => join(root, MIGRATIONS_DIR, `${id}.snapshot.json`);
      try {
        const [alphas, betas] = ['20260101000002_create_alphas', '20260101000003_create_betas'];
        declare('fork_base');
        await generate(root, 'initial', '20260101000001_initial');
        declare('fork_base', 'fork_alphas');
        await generate(root, 'create alphas', alphas);
        declare('fork_base', 'fork_alphas', 'fork_betas');
        await generate(root, 'create betas', betas);
        // Only what each one changed, and `x db gen` found the parent it had renamed itself.
        const names = (json: { changed: readonly { name: string }[] }) =>
          json.changed.map(({ name }) => name);
        expect(names(await Bun.file(file(alphas)).json())).toEqual(['fork_alphas']);
        expect(names(await Bun.file(file(betas)).json())).toEqual(['fork_betas']);
        expect(await checkMigrationDrift(root)).toEqual([]);

        const json = (await Bun.file(file(alphas)).json()) as object;
        const dropped = [{ schema: 'public', name: 'never_there' }];
        await Bun.write(file(alphas), JSON.stringify({ ...json, dropped }));
        const before = await filesOf(root);
        const [finding] = await checkMigrationDrift(root);
        expect(finding?.code).toBe('X_MIGRATION_SNAPSHOT_EDITED');
        const refused = await dbCommand.run(ctxFor(['db', 'gen', 'more'], root));
        expect(refused.findings?.map(({ code }) => code)).toEqual(['X_MIGRATION_SNAPSHOT_EDITED']);
        expect(await filesOf(root)).toEqual(before);

        const recorded = await dbCommand.run(ctxFor(['db', 'gen', '--merge-fork'], root));
        expect(recorded.findings ?? []).toEqual([]);
        expect(recorded.data).toMatchObject({ outcome: 'fork-merged', migration: null });
        const after = await filesOf(root);
        const moved = Object.keys(after).filter((name) => after[name] !== before[name]);
        expect(moved).toEqual([`${betas}.snapshot.json`]);
        expect(await checkMigrationDrift(root)).toEqual([]);

        // The first one edited: the second is written again, so the third stands on another file too.
        const first = (await Bun.file(file('20260101000001_initial')).json()) as object;
        await Bun.write(file('20260101000001_initial'), JSON.stringify({ ...first, note: 1 }));
        const all = await dbCommand.run(ctxFor(['db', 'gen', '--merge-fork'], root));
        expect(all.data).toMatchObject({ outcome: 'fork-merged', forkRepairs: 2 });
        const last = await filesOf(root);
        expect(Object.keys(last).filter((name) => last[name] !== after[name])).toEqual(
          ['20260101000001_initial', alphas, betas].map(snapshotFileName),
        );
        expect(await checkMigrationDrift(root)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
        restore();
      }
    },
    REPLAY_MS,
  );

  // The merge writes a table's indexes by name and the next migration as they are declared: each of
  // the two held every table of the app, and named each one as touched.
  test(
    'the merge and the migration after it hold what each one changed, and no table whose order differs',
    async () => {
      const restore = isolateEntityRegistry();
      const root = await appRoot();
      const team = (...tables: readonly string[]): void => {
        declare(...tables);
        entity('fork_team', {
          columns: { id: uuid().primaryKey(), lead: uuid(), desk: uuid() },
          indexes: [{ on: ['lead'] }, { on: ['desk'] }],
        });
      };
      const changedBy = async (id: string): Promise<readonly string[]> => {
        const sidecar = Bun.file(join(root, MIGRATIONS_DIR, `${id}.snapshot.json`));
        const { changed } = (await sidecar.json()) as { changed: readonly { name: string }[] };
        return changed.map(({ name }) => name);
      };
      try {
        const [alphas, betas] = ['20260101000002_alphas', '20260101000003_betas'];
        team();
        await generate(root, 'initial', '20260101000001_initial');
        const parent = await filesOf(root);
        team('fork_alphas');
        await generate(root, 'alphas', alphas);
        const left = await filesOf(root);
        for (const name of Object.keys(left)) {
          if (!(name in parent)) rmSync(join(root, MIGRATIONS_DIR, name));
        }
        team('fork_betas');
        await generate(root, 'betas', betas);
        for (const [name, text] of Object.entries(left)) {
          await Bun.write(join(root, MIGRATIONS_DIR, name), text);
        }
        team('fork_alphas', 'fork_betas');
        const merged = await dbCommand.run(ctxFor(['db', 'gen', '--merge-fork'], root));
        expect(merged.data).toMatchObject({ outcome: 'fork-merged' });
        expect(await changedBy(betas)).toEqual(['fork_betas']);

        team('fork_alphas', 'fork_betas', 'fork_gammas');
        const next = await dbCommand.run(ctxFor(['db', 'gen', 'gammas'], root));
        expect(next.findings ?? []).toEqual([]);
        expect(next.data).toMatchObject({ tables: ['fork_gammas'] });
        const { migration } = next.data as { readonly migration: string };
        expect(await changedBy(migration)).toEqual(['fork_gammas']);
      } finally {
        rmSync(root, { recursive: true, force: true });
        restore();
      }
    },
    REPLAY_MS,
  );

  // The first of four is edited, which `--merge-fork` records; what stands later it cannot put right.
  test.each([
    [
      'two migrations create one table',
      'X_MIGRATION_FORKED',
      async (at: (id: string) => string) => {
        await Bun.write(`${at('4_gammas')}.sql`, 'create table "fork_alphas" ("id" uuid);\n');
      },
    ],
    [
      'a parent is gone',
      'X_MIGRATION_SNAPSHOT_MISSING',
      async (at: (id: string) => string) => rmSync(`${at('3_betas')}.snapshot.json`),
    ],
    [
      'a newer release wrote one',
      'X_MIGRATION_SNAPSHOT_MISSING',
      async (at: (id: string) => string) => {
        const betas = Bun.file(`${at('3_betas')}.snapshot.json`);
        const json = (await betas.json()) as object;
        await Bun.write(betas, JSON.stringify({ ...json, needs: '@ultimat3/db >=99' }));
      },
    ],
    [
      'the newest records none',
      'X_MIGRATION_SNAPSHOT_MISSING',
      async (at: (id: string) => string) => rmSync(`${at('4_gammas')}.snapshot.json`),
    ],
  ])('--merge-fork refused because %s leaves every file as it was', async (_, code, spoil) => {
    const restore = isolateEntityRegistry();
    const root = await appRoot();
    const at = (id: string): string => join(root, MIGRATIONS_DIR, id);
    try {
      const names = ['1_base', '2_alphas', '3_betas', '4_gammas'];
      const tables = names.map((id) => `fork_${id.slice(2)}`);
      declare(...tables);
      const whole = snapshotOf(registeredEntities().map((entry) => entry.describe())).tables;
      let before: Parameters<typeof writeSnapshot>[3];
      for (const [index, id] of names.entries()) {
        const made = tables.slice(0, index + 1);
        const snapshot = { tables: whole.filter(({ name }) => made.includes(name)) };
        await Bun.write(`${at(id)}.sql`, `create table "${tables[index]}" ("id" uuid);\n`);
        await writeSnapshot(root, id, snapshot, before);
        before = { id, snapshot };
      }
      expect(await readMigrations(root)).toHaveLength(4);
      const first = Bun.file(`${at('1_base')}.snapshot.json`);
      await Bun.write(first, JSON.stringify({ ...((await first.json()) as object), note: 1 }));
      await spoil(at);
      const files = await filesOf(root);
      const refused = await dbCommand.run(ctxFor(['db', 'gen', '--merge-fork'], root));
      expect(refused.findings?.map((finding) => finding.code)).toEqual([code]);
      expect(await filesOf(root)).toEqual(files);
    } finally {
      rmSync(root, { recursive: true, force: true });
      restore();
    }
  });

  test('--merge-fork parses for gen and is refused elsewhere', () => {
    expect(flagBool(parseArgs(['db', 'gen', '--merge-fork'], SPECS), 'merge-fork')).toBe(true);
    expect(() => parseArgs(['db', 'migrate', '--merge-fork'], SPECS)).toThrow();
  });
});

/** Reads `stream` until `wanted` appears, or to its end: a run that never waits has ended by then. */
async function sawLine(stream: ReadableStream<Uint8Array>, wanted: string): Promise<boolean> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    if (text.includes(wanted)) return true;
  }
  return false;
}

/** A second process, because the lock is per descriptor and the race it closes is between CLIs. */
const genInChild = (root: string, env: Readonly<Record<string, string>>) =>
  Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { entity, uuid } from '@ultimat3/entity';
       import { dbCommand } from ${JSON.stringify(join(import.meta.dir, 'cmd-db.ts'))};
       import { REQUIRED_BUN } from ${JSON.stringify(join(import.meta.dir, 'app-root.ts'))};
       import { exec } from ${JSON.stringify(join(import.meta.dir, 'exec.ts'))};
       import { parseArgs } from ${JSON.stringify(join(import.meta.dir, 'parse.ts'))};
       import { SPECS } from ${JSON.stringify(join(import.meta.dir, 'registry.ts'))};
       for (const table of ['fork_one', 'fork_two']) entity(table, { columns: { id: uuid().primaryKey() } });
       const result = await dbCommand.run({
         args: parseArgs(['db', 'gen', 'create one'], SPECS),
         cwd: ${JSON.stringify(root)},
         runner: exec,
         env: Bun.env,
         bunVersion: REQUIRED_BUN,
       });
       console.log(JSON.stringify({ ok: result.ok, summary: result.summary }));`,
    ],
    { cwd: import.meta.dir, env, stdout: 'pipe', stderr: 'pipe', timeout: REPLAY_MS },
  );

// flock(2) does not exist there, so the ledger and this lock are off (`heavy-flock.ts`).
describe.skipIf(process.platform === 'win32')('x db gen in one checkout', () => {
  test(
    'a run waits for the one in progress, then sees its migration and writes none',
    async () => {
      const restore = isolateEntityRegistry();
      const root = await appRoot();
      const ledger = mkdtempSync(join(tmpdir(), 'x-db-fork-ledger-'));
      // `CI` cleared and a ledger of its own: this lock is the machine ledger's, off under CI.
      const env = {
        CI: '',
        ...Object.fromEntries(CI_RUNNER_ENV.map((name) => [name, ''])),
        [HEAVY_DIR_ENV]: ledger,
      };
      const childEnv = { ...Bun.env, ...env } as Record<string, string>;
      try {
        declare('fork_one', 'fork_two');
        const child = await withCheckoutLock(
          { name: 'db-gen', root, env },
          { env: {}, fds: [] },
          async () => {
            const started = genInChild(root, childEnv);
            // Without the lock the child finishes here and the stream ends with no such line.
            expect(await sawLine(started.stderr, 'db-gen lock')).toBe(true);
            expect(await readMigrations(root)).toEqual([]);
            return started;
          },
        );
        expect(await child.exited).toBe(0);
        const body = JSON.parse(await new Response(child.stdout).text()) as {
          readonly summary: string;
        };
        const migrations = await readMigrations(root);
        expect(migrations).toHaveLength(1);
        const id = migrations[0]?.id ?? expect.unreachable('one migration was written');
        expect(body.summary).toBe(
          msg('cli.db.gen.writtenTables', { id, tables: 'fork_one, fork_two' }),
        );

        const later = await dbCommand.run(ctxFor(['db', 'gen', 'create two'], root, env));
        expect(later.ok).toBe(true);
        expect(later.data).toMatchObject({ migration: null, newest: id });
        expect(later.lines).toContain(msg('cli.db.gen.newest', { id }));
        expect(await readMigrations(root)).toHaveLength(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(ledger, { recursive: true, force: true });
        restore();
      }
    },
    REPLAY_MS,
  );
});
