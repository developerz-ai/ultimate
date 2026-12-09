// #1281, for an action: a key the input schema does not declare is refused as `X_INPUT_INVALID`,
// one issue per key addressed by its path and naming the nearest declared key — on every surface,
// because the one parse is where it is decided. What a surface carries for itself (a page POST's
// URL members are the action's, a job's input is the caller's) is held to the same rule.

import { describe, expect, test } from 'bun:test';
import { ctxOf, isUltimateError, userActor } from '@ultimat3/core';
import type { HttpConfig } from '@ultimat3/http';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { MAX_ISSUES, t } from '@ultimat3/schema';
import { action } from './action';
import { InputInvalidError } from './errors';
import { toRoute } from './http';
import { invoke } from './invoke';
import { toJobHandle } from './job-handle';
import { parseActionInput } from './validate';
import { unknownKeyRefusal } from './validate-unknown-keys';

const listTickets = action({
  input: t.object({ limit: t.number, filter: t.object({ status: t.string }).optional() }),
  output: t.object({ limit: t.number }),
  policy: allow(),
  handle: ({ input }) => ({ limit: input.limit }),
}).named('listTickets');

const oneProcess = (): HttpConfig => defineHttpConfig({ rateLimit: { scope: 'process' } });

const route = toRoute(listTickets);
const ctx = ctxOf({ actor: userActor({ id: 'u1' }) });

const post = (body: unknown): Promise<Response> =>
  httpServer({
    routes: [route],
    config: oneProcess(),
    hooks: { authenticate: () => userActor({ id: 'u1' }) },
  }).fetch(
    new Request(`http://dev.test${route.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://dev.test' },
      body: JSON.stringify(body),
    }),
  );

const refusalOf = async (run: () => Promise<unknown>): Promise<InputInvalidError> => {
  const failure = await run().catch((error: unknown) => error);
  if (!(failure instanceof InputInvalidError)) {
    return expect.unreachable(`expected an InputInvalidError, got ${String(failure)}`);
  }
  return failure;
};

describe('an action input carrying an undeclared key', () => {
  test('over HTTP: 400 X_INPUT_INVALID, the key addressed by path and `limit` named', async () => {
    const clean = await post({ limit: 1 });
    expect(clean.status).toBe(200);
    const typo = await post({ limit: 1, limt: 5 });

    expect(typo.status).toBe(400);
    const problem = (await typo.json()) as {
      code: string;
      issues: readonly { path: string; message: string }[];
    };
    expect(problem.code).toBe('X_INPUT_INVALID');
    expect(problem.issues.map((issue) => issue.path)).toEqual(['limt']);
    expect(problem.issues[0]?.message).toContain('"limit"');
  });

  test('a nested key is named by its path, and a key with no near name carries none', async () => {
    const failure = await refusalOf(() =>
      invoke(
        listTickets,
        { limit: 1, filter: { status: 'open', stauts: 'x' }, zzzzzz: 1 },
        { ctx },
      ),
    );
    expect(failure.issues?.map((issue) => issue.path)).toEqual(['filter.stauts', 'zzzzzz']);
    expect(failure.issues?.[0]?.message).toContain('"status"');
    expect(failure.issues?.[1]?.message).not.toContain('did you mean');
    expect(failure.cause).toContain('filter.stauts');
  });

  test('a refusal on other grounds names the undeclared key too: one round trip, every mistake', async () => {
    const failure = await refusalOf(() => invoke(listTickets, { limt: 5 }, { ctx }));
    expect(failure.issues?.map((issue) => issue.path)).toEqual(['limit', 'limt']);
  });

  test('the MCP surface and a job are refused by the same parse', async () => {
    const mcp = await refusalOf(() =>
      invoke(listTickets, { limit: 1, limt: 5 }, { ctx, surface: 'mcp' }),
    );
    expect(mcp.code).toBe('X_INPUT_INVALID');
    const job = await refusalOf(() =>
      toJobHandle(listTickets).invoke({ limit: 1, limt: 5 } as { limit: number }, ctx),
    );
    expect(job.issues?.map((issue) => issue.path)).toEqual(['limt']);
  });

  test('a clean input passes, and records, JSON and money stay open', async () => {
    expect(await invoke(listTickets, { limit: 1, filter: { status: 'open' } }, { ctx })).toEqual({
      limit: 1,
    });
    const open = t.object({
      tags: t.record(t.string),
      blob: t.json(),
      price: t.money,
    });
    const raw = {
      tags: { any: 'x' },
      blob: { deep: { anything: 1 } },
      price: { minor: 1, currency: 'EUR' },
    };
    expect(await parseActionInput(open, raw, 'open')).toEqual(raw);
  });

  test('a discriminated union refuses a key borrowed from the sibling arm', async () => {
    const shape = t.discriminatedUnion(
      'kind',
      t.object({ kind: t.literal('a'), alpha: t.string }),
      t.object({ kind: t.literal('b'), beta: t.string }),
    );
    const failure = await refusalOf(() =>
      parseActionInput(shape, { kind: 'a', alpha: 'x', beta: 'y' }, 'pick'),
    );
    expect(failure.issues?.map((issue) => issue.path)).toEqual(['beta']);
  });

  // The key is the caller's: a 1 MiB body can carry one 1M-char key, and asking for its nearest
  // declared name cost ~300 MB and most of a second of sync CPU on every request.
  test('a million-character key is refused, bounded, and costs no suggestion', () => {
    const huge = 'l'.repeat(1_000_000);
    const started = performance.now();
    const refusal = unknownKeyRefusal(t.object({ limit: t.number }), { limit: 1, [huge]: 1 });
    expect(performance.now() - started).toBeLessThan(50);
    expect(refusal.rename).toBeUndefined();
    expect(refusal.issues[0]?.path.length).toBeLessThanOrEqual(129);
    expect(refusal.issues[0]?.message).not.toContain(huge);
  });

  test('a flood of undeclared keys is a list no longer than MAX_ISSUES, said to be a prefix', async () => {
    const flood = Object.fromEntries(
      Array.from({ length: MAX_ISSUES + 50 }, (_, i) => [`k${i}`, i]),
    );
    const failure = await refusalOf(() => invoke(listTickets, { limit: 1, ...flood }, { ctx }));
    expect(failure.issues).toHaveLength(MAX_ISSUES);
    expect(failure.issuesTruncated).toBe(true);
  });

  // A parse that already filled the list leaves no room for an unknown-key issue: walking for one
  // was work no answer could carry, and a rename for a key the list does not hold misdirects.
  test('a parse that fills the issue budget earns no unknown-key walk: capped, no rename', async () => {
    const shape = t.object({ limit: t.number.optional(), items: t.array(t.number) });
    const raw = { items: Array.from({ length: MAX_ISSUES + 400 }, () => 'x'), limt: 1 };
    const failure = await refusalOf(() => parseActionInput(shape, raw, 'bulk'));
    expect(failure.issues).toHaveLength(MAX_ISSUES);
    expect(failure.issuesTruncated).toBe(true);
    expect(failure.fix).not.toContain('rename');
  });

  test('otherwise the walk gets only the remaining budget, and a rename only for a listed key', async () => {
    const shape = t.object({ limit: t.number.optional(), items: t.array(t.number) });
    const raw = { items: Array.from({ length: MAX_ISSUES - 1 }, () => 'x'), zzzzzz: 1, limt: 2 };
    const failure = await refusalOf(() => parseActionInput(shape, raw, 'bulk'));
    expect(failure.issues).toHaveLength(MAX_ISSUES);
    expect(failure.issues?.at(-1)?.path).toBe('zzzzzz');
    expect(failure.issuesTruncated).toBe(true);
    expect(failure.fix).not.toContain('rename');
    const direct = unknownKeyRefusal(shape, raw, 1);
    expect(direct.issues.map((issue) => issue.path)).toEqual(['zzzzzz']);
    expect(direct.truncated).toBe(true);
    expect(direct.rename).toBeUndefined();
    expect(unknownKeyRefusal(shape, raw, 0)).toEqual({ issues: [], truncated: true });
  });

  test('the fix line still prints the schema, and names the rename after the comment', async () => {
    const failure = await refusalOf(() => invoke(listTickets, { limt: 5 }, { ctx }));
    expect(failure.fix).toBe(
      'x actions show listTickets --json  # prints the expected input schema; rename "limt" to "limit" in the caller',
    );
    const none = await refusalOf(() => invoke(listTickets, { limit: 1, zzzzzz: 1 }, { ctx }));
    expect(none.fix).not.toContain('rename');
  });

  test('a hostile key reaches the fix line only as an inert, one-line JSON string', async () => {
    for (const key of ['lim\nt', 'lim$t', 'lim`t']) {
      const hostile = await refusalOf(() =>
        parseActionInput(t.object({ limit: t.number }), { limit: 1, [key]: 1 }, 'probe'),
      );
      // `limit` is sent beside it, so the line says to remove the key — still the caller's text.
      expect(hostile.fix).toContain('remove');
      expect(hostile.fix).not.toContain('\n');
      expect(hostile.fix).toContain('#');
      // After `#`: a comment to every POSIX shell, so the caller's text never runs.
      expect(hostile.fix.indexOf('remove')).toBeGreaterThan(hostile.fix.indexOf('#'));
    }
  });

  test('the first near name rides as the rename the fix line names', () => {
    const refusal = unknownKeyRefusal(listTickets.input, { limit: 1, zzzzzz: 1, limt: 2 });
    expect(refusal.rename).toEqual({ path: 'limt', nearest: 'limit', taken: true });
    expect(unknownKeyRefusal(listTickets.input, { limt: 2 }).rename).toEqual({
      path: 'limt',
      nearest: 'limit',
      taken: false,
    });
  });

  // Renaming `limt` to a `limit` the object already carries would send it twice: the extra key goes.
  test('a near name the same object already carries: remove the extra key, never rename', async () => {
    const failure = await refusalOf(() => invoke(listTickets, { limit: 1, limt: 5 }, { ctx }));
    expect(failure.fix).toBe(
      'x actions show listTickets --json  # prints the expected input schema; remove "limt" in the caller — "limit" is already sent',
    );
    expect(failure.issues?.[0]?.message).not.toContain('did you mean');
    expect(failure.issues?.[0]?.message).toContain('"limit"');
  });

  test('a schema the active provider cannot describe is judged by its own parse alone', async () => {
    const foreign = {
      '~standard': {
        version: 1 as const,
        vendor: 'foreign',
        validate: (value: unknown) => ({ value }),
      },
    };
    expect(await parseActionInput(foreign, { anything: 1 }, 'foreign')).toEqual({ anything: 1 });
    expect(isUltimateError(unknownKeyRefusal(foreign, { anything: 1 }))).toBe(false);
    expect(unknownKeyRefusal(foreign, { anything: 1 }).issues).toEqual([]);
  });
});

test('an exactly full issue list is complete', () => {
  const raw = Object.fromEntries(
    Array.from({ length: MAX_ISSUES }, (_, index) => [`k${index}`, 1]),
  );
  const refusal = unknownKeyRefusal(t.object({ limit: t.number.optional() }), raw);
  expect(refusal.issues).toHaveLength(MAX_ISSUES);
  expect(refusal.truncated).toBe(false);
});

test('a clipped object path cannot produce a rename target', () => {
  const parent = 'p'.repeat(128);
  const schema = t.object({ [parent]: t.object({ limit: t.number.optional() }) });
  const refusal = unknownKeyRefusal(schema, { [parent]: { limt: 1 } });
  expect(refusal.issues[0]?.path).toBe(`${parent}…`);
  expect(refusal.issues[0]?.message).not.toContain('did you mean');
  expect(refusal.rename).toBeUndefined();
});
