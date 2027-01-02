// A queued chunk of an action that saves as it goes, over a log that cannot take one of its entries.
// A row whose start is not in the trail never ran, and neither does the next: a run with no record
// stops. A row whose end is not there is done, so its step is over and the next row has its turn.

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { logger, UltimateError } from '@ultimat3/core';
import { clearRegistry, database, entity, memoryDriver, text, uuid } from '@ultimat3/entity';
import { type AuditDraft, memoryAuditLog } from './audit';
import { AUDIT_END_LOST } from './audit-end';
import { staticAuthz } from './authz';
import { ADMIN_BATCH_ENTRY_LOST, type RowStep, runBatchChunk } from './batch-job';

const { defineAdmin } = await import('./admin');
const { clearAdminMounts } = await import('./mounts');

const ENTITY = 'batch_saves_orgs';
const orgs = entity(ENTITY, { columns: { id: uuid().primaryKey(), name: text({ max: 80 }) } });
const db = database({ orgs }, { driver: memoryDriver() });
const PERMS = ['admin:read', 'admin:write', `${ENTITY}:read`, `${ENTITY}:write`];

const handled: string[] = [];
/** Which entry of a call the log refuses. */
let refuses: (draft: AuditDraft) => boolean = () => false;
const refusal = () =>
  new UltimateError({ code: 'X_ADMIN_INVALID', cause: 'the log is down', fix: 'x doctor' });
const ids: string[] = [];

beforeAll(async () => {
  const log = memoryAuditLog();
  defineAdmin({
    basePath: '/batch-saves',
    entities: [orgs],
    db,
    audit: {
      ...log,
      append: (draft) => (refuses(draft) ? Promise.reject(refusal()) : log.append(draft)),
    },
    auth: { authz: staticAuthz(PERMS) },
    actions: [
      {
        name: 'org.suspend',
        permission: `${ENTITY}:write`,
        entity: ENTITY,
        batch: true,
        savesAsItGoes: true,
        handle: async ({ input }) => {
          handled.push(String(input['id']));
        },
      },
    ],
  });
  for (const name of ['first', 'second']) ids.push(String((await db.orgs.insert({ name })).id));
});
afterEach(() => {
  handled.length = 0;
});
afterAll(() => {
  clearAdminMounts();
  clearRegistry();
});

/** The chunk over both rows: how it ended, the steps that did, and what was logged. */
async function chunk() {
  const error = spyOn(logger, 'error').mockImplementation(() => undefined);
  const over: string[] = [];
  const asStep: RowStep = async (name, run) => {
    const rows = await run();
    over.push(name);
    return rows;
  };
  try {
    const ended = await runBatchChunk(
      {
        basePath: '/batch-saves',
        entity: ENTITY,
        action: 'org.suspend',
        ids,
        input: '{}',
        batchId: 'b-1',
        index: 0,
        requestId: 'r-1',
        actor: { id: 'u-op', roles: ['ops'], permissions: PERMS },
      },
      asStep,
    ).catch((thrown: unknown) => thrown);
    return { ended, over, logged: error.mock.calls.map(([message]) => message) };
  } finally {
    error.mockRestore();
  }
}

describe('unit · a chunk of an action that saves as it goes', () => {
  test('a start that is lost stops it there: that row did not run, nor does the next', async () => {
    refuses = (draft) => draft.started === true;
    const { ended, over, logged } = await chunk();
    expect(ended).toBeUltimateError('X_ADMIN_INVALID');
    expect(handled).toEqual([]);
    expect(over).toEqual([]);
    expect(logged).toContain(ADMIN_BATCH_ENTRY_LOST);
  });

  test('an end that is lost does not: both rows ran once, and both steps are over', async () => {
    refuses = (draft) => draft.startId !== undefined;
    const { ended, over, logged } = await chunk();
    expect(ended).toMatchObject([{ outcome: 'done' }, { outcome: 'done' }]);
    expect(handled).toEqual(ids);
    expect(over).toEqual(['row:0', 'row:1']);
    expect(logged).toEqual([AUDIT_END_LOST, AUDIT_END_LOST]);
  });
});
