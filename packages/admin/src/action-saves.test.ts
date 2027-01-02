// An action that saves as it goes (`savesAsItGoes`): each of its entries stands by itself. `started`
// is in the trail before the handler begins, or the handler does not run; its end is written after,
// and an end that cannot be written changes nothing of what the handler answered. The log here keeps
// what a transaction would; `audit-atomic.contract` runs the same on a real Postgres.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { collectMetrics, logger, UltimateError } from '@ultimat3/core';
import { invokeAdminAction } from './action-gate';
import { type AuditDraft, type AuditEntry, type AuditLog, memoryAuditLog } from './audit';
import { AUDIT_COPY_LOST, AUDIT_END_LOST, AUDIT_ENDS_LOST_TOTAL } from './audit-end';
import { watched } from './audit-seam';
import { staticAuthz } from './authz';
import type { AdminAction } from './registry';

const sinkDown = () =>
  new UltimateError({ code: 'X_ADMIN_INVALID', cause: 'sink down', fix: 'x doctor' });
/** What a second person's approval is asked with: its code is in the cause, and nowhere else. */
const needsApproval = () =>
  new UltimateError({ code: 'X_FORBIDDEN', cause: 'approve with code 4711', fix: 'x doctor' });

const happened: string[] = [];
const broken = new Set<string>();
/** Which of a call's entries it is: a start is let through, as what ends well is, and says it is one. */
const which = (entry: AuditDraft | AuditEntry): string =>
  entry.started === true ? 'started' : entry.outcome;
let inside = false;

/** A memory log that says what was written when, and refuses the outcomes in `broken`. */
const journal = (): AuditLog => {
  const inner = memoryAuditLog();
  return {
    kind: 'journal',
    entries: (query) => inner.entries(query),
    async append(draft: AuditDraft) {
      happened.push(`${which(draft)}${inside ? ' in a unit' : ''}`);
      if (broken.has(which(draft))) throw sinkDown();
      return inner.append(draft);
    },
    async atomic(run) {
      inside = true;
      try {
        return await run();
      } finally {
        inside = false;
      }
    },
  };
};

const run = (log: AuditLog, handle: () => Promise<unknown>, over: Partial<AdminAction> = {}) =>
  invokeAdminAction({
    action: {
      name: 'org.suspend',
      permission: 'orgs:write',
      entity: 'orgs',
      savesAsItGoes: true,
      handle: async () => {
        happened.push(`handler${inside ? ' in a unit' : ''}`);
        return handle();
      },
      ...over,
    },
    input: { id: 'org-1' },
    subject: { entity: 'orgs', id: 'org-1' },
    actor: { id: 'u-op', roles: ['ops'] },
    authz: staticAuthz(['admin:write', 'orgs:write']),
    audit: log,
    requestId: 'r-1',
  });

/** How many ends of `outcome` a scrape of this process would say were lost. */
const counted = (outcome: string): number => {
  const metric = collectMetrics().metrics.find((m) => m.descriptor.name === AUDIT_ENDS_LOST_TOTAL);
  const point = metric?.points.find((each) => each.attributes['outcome'] === outcome);
  return point !== undefined && 'value' in point ? point.value : 0;
};

/** What was logged as a lost end while `work` ran, and by how much the counter rose. */
async function lostEnds(work: () => Promise<unknown>) {
  const error = spyOn(logger, 'error').mockImplementation(() => undefined);
  const before = { allowed: counted('allowed'), failed: counted('failed') };
  try {
    await work();
    return {
      lines: error.mock.calls.filter(([message]) => message === AUDIT_END_LOST),
      copies: error.mock.calls.filter(([message]) => message === AUDIT_COPY_LOST),
      allowed: counted('allowed') - before.allowed,
      failed: counted('failed') - before.failed,
    };
  } finally {
    error.mockRestore();
  }
}

afterEach(() => {
  happened.length = 0;
  broken.clear();
});

describe('unit · an action that saves as it goes', () => {
  test('is in the trail before it begins, and ends there: no entry and no handler in a unit', async () => {
    const log = journal();
    const result = await run(log, async () => 'answer');
    expect(happened).toEqual(['started', 'handler', 'allowed']);
    expect(result).toMatchObject({ ok: true, value: 'answer', audit: { outcome: 'allowed' } });
    const [end, start] = await log.entries();
    expect(start).toMatchObject({
      started: true,
      outcome: 'allowed',
      reason: 'admin.audit.let-through',
      entityId: 'org-1',
      requestId: 'r-1',
    });
    expect(end?.started).toBeUndefined();
    expect(end?.startId).toBe(start?.id ?? 'no start');
    expect(start?.unfinished).toBeUndefined();
  });

  test('a refusal reaches the caller as it was thrown, and the trail says how the call ended', async () => {
    const log = journal();
    const refusal = needsApproval();
    await expect(run(log, () => Promise.reject(refusal))).rejects.toBe(refusal);
    expect(happened).toEqual(['started', 'handler', 'failed']);
    expect((await log.entries())[0]).toMatchObject({
      outcome: 'failed',
      reason: 'admin.error.action-failed',
    });
  });

  test('does not run where its start cannot be written', async () => {
    broken.add('started');
    await expect(run(journal(), async () => 'answer')).rejects.toBeUltimateError('X_ADMIN_INVALID');
    expect(happened).toEqual(['started']);
  });

  test('an end that cannot be written is logged and counted, and the answer stands', async () => {
    broken.add('allowed');
    const log = journal();
    const lost = await lostEnds(async () => {
      const result = await run(log, async () => 'answer');
      // The entry it can answer with: the call's own start.
      expect(result).toMatchObject({ ok: true, value: 'answer', audit: { started: true } });
    });
    expect(lost).toMatchObject({ allowed: 1, failed: 0 });
    expect(lost.lines).toHaveLength(1);
    expect(lost.lines[0]?.[1]).toMatchObject({
      operation: 'org.suspend',
      outcome: 'allowed',
      requestId: 'r-1',
    });
    expect((await log.entries())[0]).toMatchObject({ started: true, unfinished: true });
  });

  test('nor does it replace the refusal, which holds the code a second person needs', async () => {
    broken.add('failed');
    const refusal = needsApproval();
    const lost = await lostEnds(() =>
      expect(run(journal(), () => Promise.reject(refusal))).rejects.toBe(refusal),
    );
    expect(lost).toMatchObject({ allowed: 0, failed: 1 });
  });

  /** A log that keeps every entry, and hands those of `refusedBy` to a sink that throws `thrown`. */
  const copied = (refusedBy: string, thrown: unknown): AuditLog =>
    memoryAuditLog({
      sinks: [
        {
          write: (entry) => (which(entry) === refusedBy ? Promise.reject(thrown) : undefined),
        },
      ],
    });
  /** As it is caught, whatever it is: a string is thrown as well as an error. */
  const thrownBy = (work: Promise<unknown>): Promise<unknown> =>
    work.then(
      () => expect.unreachable('it threw nothing'),
      (thrown: unknown) => thrown,
    );

  test.each([
    ['an error', sinkDown()],
    ['a string', 'sink down'],
  ])(
    'an end that is there and was not copied is no lost end: it is the answer (%s)',
    async (_what, thrown) => {
      const log = copied('allowed', thrown);
      const lost = await lostEnds(async () => {
        const result = await run(log, async () => 'answer');
        expect(result).toMatchObject({ ok: true, value: 'answer' });
        expect(result.audit.startId).toBeDefined();
      });
      expect(lost).toMatchObject({ allowed: 0, failed: 0, lines: [] });
      expect(lost.copies).toHaveLength(1);
      expect(await log.entries({ unfinished: true })).toEqual([]);
    },
  );

  test.each([
    ['an error', sinkDown()],
    ['a string', 'sink down'],
  ])(
    'a start that was not copied stops the call, and is not left open (%s)',
    async (_what, thrown) => {
      const log = copied('started', thrown);
      const lost = await lostEnds(async () => {
        expect(await thrownBy(run(log, async () => 'answer'))).toBe(thrown);
      });
      expect(happened).toEqual([]);
      expect(lost).toMatchObject({ lines: [], copies: [] });
      const [end, start] = await log.entries();
      expect(end).toMatchObject({ outcome: 'failed', reason: 'admin.audit.not-begun' });
      expect(end?.startId).toBe(start?.id ?? 'no start');
    },
  );

  test('two calls at once whose sink throws one and the same error each end their own start', async () => {
    const log = copied('started', sinkDown());
    await Promise.allSettled([run(log, async () => 1), run(log, async () => 2)]);
    const entries = await log.entries();
    const starts = entries.filter((entry) => entry.started === true).map((entry) => entry.id);
    expect(starts).toHaveLength(2);
    expect(entries.flatMap((entry) => entry.startId ?? []).sort()).toEqual(starts.sort());
    expect(await log.entries({ unfinished: true })).toEqual([]);
  });

  test('an entry the store refused with the error a sink threw before is not the one before', async () => {
    const same = sinkDown();
    const log = copied('started', same);
    await thrownBy(run(log, async () => 1));
    const refusing: AuditLog = { ...log, append: () => Promise.reject(same) };
    await thrownBy(run(refusing, async () => 2));
    // The first call's start and its end, and nothing of the second.
    expect(await log.entries()).toHaveLength(2);
  });

  test('on a worker a lost start stops the chunk, and a lost end does not run the row again', async () => {
    broken.add('allowed');
    const ended = watched(journal());
    await lostEnds(() => run(ended.log, async () => 'answer'));
    expect(ended.lost()).toBeUndefined();
    broken.clear();
    broken.add('started');
    const begun = watched(journal());
    await run(begun.log, async () => 'answer').catch(() => undefined);
    expect(begun.lost()).toBeDefined();
  });
});

describe('unit · an action that does not say so is one unit with its entry', () => {
  test('its handler and its entry are, and there is no start', async () => {
    await run(journal(), async () => 'answer', { savesAsItGoes: false });
    expect(happened).toEqual(['handler in a unit', 'allowed in a unit']);
  });

  test('its refusal outlives an entry that cannot be written too', async () => {
    broken.add('failed');
    const refusal = needsApproval();
    const lost = await lostEnds(() =>
      expect(run(journal(), () => Promise.reject(refusal), { savesAsItGoes: false })).rejects.toBe(
        refusal,
      ),
    );
    expect(lost).toMatchObject({ failed: 1 });
  });

  test('and its `allowed` entry still takes the write back with it', async () => {
    broken.add('allowed');
    await expect(
      run(journal(), async () => 'answer', { savesAsItGoes: false }),
    ).rejects.toBeUltimateError('X_ADMIN_INVALID');
    expect(happened).toEqual(['handler in a unit', 'allowed in a unit', 'failed']);
  });
});
