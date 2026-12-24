// `x exercise` on two leaks, end to end on a real scratch database. A member directory that answers
// every org's `x_users` changes no app's colour against 33.2.0: said first and once, green for an
// action, and for a query still what `unprovenMax` counts. Over the app's own table it was red and is.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
// Loaded here so its `mail.send` job registers before `beforeEach` isolates the registry.
import '@ultimat3/mail';
// why: Bun ships no recursive delete.
import { rm } from 'node:fs/promises';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { action, resetActions, t } from '@ultimat3/action';
import { registerActions } from '@ultimat3/action/loader';
import { db, generateMigration, sql } from '@ultimat3/db';
import { entity, text, uuid } from '@ultimat3/entity';
import { registeredJobs, resetJobs, restoreJobs } from '@ultimat3/jobs';
import {
  can,
  clearPermissions,
  clearRoles,
  definePermissions,
  defineRoles,
} from '@ultimat3/policy';
import { from, query, resetQueries } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { isolateEntityRegistry } from '@ultimat3/testing/registry-isolation';
import { REQUIRED_BUN } from './app-root';
import { exerciseCommand } from './cmd-exercise';
import type { CommandContext } from './command';
import { MIGRATIONS_DIR } from './migrations';
import type { CommandResult } from './output';
import type { FlagValue } from './parse';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.exercise-leaks-fixture'));
const PASS_MS = 60_000;

const run = (): Promise<CommandResult> => {
  const ctx: CommandContext = {
    args: {
      command: 'exercise',
      subcommand: undefined,
      positionals: [],
      flags: new Map<string, FlagValue>([['seed', '7']]),
      json: true,
      help: false,
      passthrough: [],
    },
    cwd: ROOT,
    runner: () => expect.unreachable('x exercise spawns nothing'),
    env: { ULTIMATE_STATE_DIR: join(ROOT, '.x') },
    bunVersion: REQUIRED_BUN,
  };
  return exerciseCommand.run(ctx);
};

const warningsOf = (result: CommandResult): readonly string[] =>
  (result.data as { warnings?: readonly string[] }).warnings ?? [];
const verdictsOf = (result: CommandResult): Record<string, string | undefined> =>
  Object.fromEntries(
    (
      result.data as unknown as { records: { name: string; tenant?: { verdict: string } }[] }
    ).records.map((one) => [one.name, one.tenant?.verdict]),
  );

const Rows = t.object({ rows: t.array(t.object({ id: t.string, shown: t.string })) });
interface Row {
  readonly id: string;
  readonly shown: string;
}

/** Every org's users: the read of `x_users` names no org. */
const xlPeople = action({
  input: t.object({}),
  output: Rows,
  policy: can('xl:read'),
  handle: async () => ({
    rows: [...(await db().query<Row>(sql`select id, email as shown from x_users`))],
  }),
});

/** The same directory as a query: 33.2.0 found no row of A's in its answer, and said `unproven`. */
const xlDirectory = query({
  input: t.object({}),
  policy: can('xl:read'),
  sql: () =>
    from<Row>('x_users', async () => [
      ...(await db().query<Row>(sql`select id, email as shown from x_users`)),
    ]),
});

/** Every org's notes: the same mistake over the app's own table. */
const xlNotes = action({
  input: t.object({}),
  output: Rows,
  policy: can('xl:read'),
  handle: async () => ({
    rows: [...(await db().query<Row>(sql`select id, body as shown from xl_notes`))],
  }),
});

const clearDeclarations = (): void => {
  resetActions();
  resetQueries();
  clearRoles();
  clearPermissions();
};

let restoreEntities: () => void = () => undefined;
let inheritedJobs: ReturnType<typeof registeredJobs> = [];
beforeAll(async () => {
  await Bun.write(join(ROOT, 'app.config.ts'), "export const config = { name: 'fixture' };\n");
});
afterAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
});
beforeEach(async () => {
  restoreEntities = isolateEntityRegistry();
  inheritedJobs = registeredJobs();
  resetJobs();
  clearDeclarations();
  definePermissions(['xl:read'] as const);
  defineRoles({ reader: { grants: ['xl:read'] } });
  const notes = entity('xl_notes', {
    columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), body: text({ max: 40 }) },
  });
  const { up } = generateMigration({
    entities: [notes.$describe()],
    name: 'xl_notes',
    now: new Date('2026-12-24T00:00:00.000Z'),
  });
  await Bun.write(join(ROOT, MIGRATIONS_DIR, '0001_xl_notes.sql'), `${up}\n`);
});
afterEach(async () => {
  clearDeclarations();
  restoreJobs(inheritedJobs);
  restoreEntities();
  await rm(join(ROOT, 'apps'), { recursive: true, force: true });
  await rm(join(ROOT, 'x.verify.json'), { force: true });
});

/** The floor `x new` writes. */
const requireEveryProof = (): Promise<number> =>
  Bun.write(join(ROOT, 'x.verify.json'), JSON.stringify({ exercise: { unprovenMax: 0 } }));

/** `apps/web/exercise.ts`, as an app would have it. */
const declare = (entry: string): Promise<number> =>
  Bun.write(
    join(ROOT, 'apps', 'web', 'exercise.ts'),
    `import { defineExercise } from '@ultimat3/testing';\n\nexport const exercise = defineExercise({ ${entry} });\n`,
  );

describe('unit · x exercise on a tenant leak', () => {
  test(
    'an action over x_users exits 0 at unprovenMax 0, the leak said first and once',
    async () => {
      registerActions({ xlPeople });
      await requireEveryProof();
      const result = await run();
      expect(result.findings ?? []).toEqual([]);
      expect(result.ok).toBe(true);
      expect(verdictsOf(result)).toEqual({ xlPeople: 'crossed' });
      const said = warningsOf(result);
      expect(said[0]).toStartWith('LEAK X_TENANT_LEAK action xlPeople');
      expect(said[0]).toContain('34.0.0 makes it red — fix: x exercise xlPeople --json');
      expect(said.filter((line) => line.includes('X_TENANT_LEAK'))).toHaveLength(1);
      // The terminal says what `--json` does: the first line, and that once.
      expect(result.lines?.[0]).toContain('! LEAK X_TENANT_LEAK');
      expect(result.lines?.filter((line) => line.includes('X_TENANT_LEAK'))).toHaveLength(1);
    },
    PASS_MS,
  );

  test(
    'a query over x_users is red at unprovenMax 0, as it was, and the red names the leak and its fix',
    async () => {
      registerQuery('xlDirectory', xlDirectory);
      await requireEveryProof();
      const result = await run();
      expect(result.ok).toBe(false);
      expect(verdictsOf(result)).toEqual({ xlDirectory: 'crossed' });
      const [floor, ...rest] = result.findings ?? [];
      expect([floor?.code, rest]).toEqual(['X_EXERCISE_UNPROVEN_ABOVE_FLOOR', []]);
      expect(floor?.cause).toContain('LEAK X_TENANT_LEAK query xlDirectory');
      expect(floor?.fix).toStartWith('x exercise xlDirectory --json');
      expect(floor?.fix).toContain('org_id');
      expect(warningsOf(result)[0]).toStartWith('LEAK X_TENANT_LEAK query xlDirectory');
      // With no floor it is what 33.2.0 said too: green, and the figure to hold.
      await rm(join(ROOT, 'x.verify.json'), { force: true });
      const open = await run();
      expect(open.ok).toBe(true);
      expect(warningsOf(open)[0]).toStartWith('LEAK X_TENANT_LEAK query xlDirectory');
      expect(warningsOf(open)[1]).toStartWith('exercise left 1 of 1');
    },
    PASS_MS,
  );

  test(
    'globalUsers says why, and nothing is left to warn of',
    async () => {
      registerActions({ xlPeople });
      await declare("xlPeople: { globalUsers: 'platform staff look up any account' }");
      const result = await run();
      expect(result.ok).toBe(true);
      expect(warningsOf(result).filter((line) => line.startsWith('LEAK'))).toEqual([]);
    },
    PASS_MS,
  );

  test(
    'the same mistake over the app’s own table is red, beside the directory’s warning',
    async () => {
      registerActions({ xlPeople, xlNotes });
      const result = await run();
      expect(result.ok).toBe(false);
      // Its whole-table read is `X_QUERY_UNINDEXED` too: the plan sweep's, not asked here.
      const tenant = (result.findings ?? []).filter((one) => one.code.startsWith('X_TENANT'));
      expect(new Set(tenant.map((one) => `${one.code} ${one.at}`))).toEqual(
        new Set(['X_TENANT_LEAK action xlNotes']),
      );
      expect(warningsOf(result)[0]).toStartWith('LEAK X_TENANT_LEAK action xlPeople');
    },
    PASS_MS,
  );
});
