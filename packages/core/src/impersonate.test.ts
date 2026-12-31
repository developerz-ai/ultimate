import { describe, expect, test } from 'bun:test';
import { actorLabel, agentActor, serviceActor, userActor } from './actor';
import { ctxOf, runWithContext, useContext, withChildContext } from './context';
import { isUltimateError } from './errors';
import { impersonate, impersonationReason, isImpersonating } from './impersonate';
import { structuredLogger } from './logger';

const support = serviceActor({ id: 'eng-7' });
const customer = userActor({ id: 'cust-99', orgId: 'org-3' });

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (thrown) {
    return isUltimateError(thrown) ? thrown.code : 'not-ultimate';
  }
  return 'no-throw';
};

const inRequest = <T>(fn: () => T): T =>
  runWithContext(ctxOf({ actor: support, logger: structuredLogger({ level: 'silent' }) }), fn);

describe('impersonate', () => {
  test('refuses a blank reason — an escape with no argument is a pragma', () => {
    expect(codeOf(() => inRequest(() => impersonate(customer, '   ', () => 1)))).toBe(
      'X_INVARIANT',
    );
  });

  test('refuses outside a request — there is no original actor to preserve', () => {
    expect(codeOf(() => impersonate(customer, 'ticket 4821', () => 1))).toBe('X_NO_CONTEXT');
  });

  test('the audit trail names the support engineer, not the customer', () => {
    const label = inRequest(() =>
      impersonate(customer, 'ticket 4821: reproduce the failed refund', () =>
        actorLabel(useContext().actor),
      ),
    );
    expect(label).toBe('service:eng-7→user:cust-99@org-3');
  });

  test('the effective actor is still the customer, so authz answers as them', () => {
    const seen = inRequest(() =>
      impersonate(customer, 'ticket 4821', () => {
        const { actor } = useContext();
        return { id: actor.id, kind: actor.kind, origin: actor.onBehalfOf };
      }),
    );
    expect(seen).toEqual({
      id: 'cust-99',
      kind: 'user',
      origin: { actorId: 'eng-7', actorKind: 'service' },
    });
  });

  test('the reason is readable inside the scope and gone outside it', () => {
    const inside = inRequest(() =>
      impersonate(customer, 'ticket 4821', () => impersonationReason()),
    );
    expect(inside).toBe('ticket 4821');
    expect(impersonationReason()).toBeUndefined();
    expect(inRequest(() => isImpersonating())).toBe(false);
  });

  test('survives an await — the reason is async-scoped, not a global', async () => {
    const seen = await inRequest(() =>
      impersonate(customer, 'ticket 4821', async () => {
        await Promise.resolve();
        return impersonationReason();
      }),
    );
    expect(seen).toBe('ticket 4821');
  });

  test('the original actor is not lost when the impersonated actor already had an origin', () => {
    const alreadyStamped = userActor({
      id: 'cust-99',
      onBehalfOf: { actorId: 'someone-else', actorKind: 'user' },
    });
    const origin = inRequest(() =>
      impersonate(alreadyStamped, 'ticket 4821', () => useContext().actor.onBehalfOf),
    );
    expect(origin).toEqual({ actorId: 'eng-7', actorKind: 'service' });
  });

  // `onBehalfOf` also says whom an agent works for. That is no swap under way, so the agent is the
  // one who starts this swap; the user it works for never asked for it.
  test('an actor that works for somebody is itself the origin of a swap it starts', () => {
    const agent = agentActor({ id: 'bot', onBehalfOf: { actorId: 'u-1', actorKind: 'user' } });
    const lines: Record<string, unknown>[] = [];
    const logger = structuredLogger({ writer: (line) => lines.push(JSON.parse(line)) });
    const origins = runWithContext(ctxOf({ actor: agent, logger }), () =>
      impersonate(customer, 'ticket 4821', () => [
        useContext().actor.onBehalfOf,
        impersonate(support, 'deeper', () => useContext().actor.onBehalfOf),
      ]),
    );
    expect(origins).toEqual([
      { actorId: 'bot', actorKind: 'agent' },
      { actorId: 'bot', actorKind: 'agent' },
    ]);
    // Whom it works for is on the line that says the swap began.
    expect(lines[0]).toMatchObject({ actorId: 'bot', onBehalfOfId: 'u-1' });
  });

  // A new scope inside an impersonation, as an in-process call or a queued run opens one: the agent in
  // it is nobody's borrowed identity, and the swap it starts is its own.
  test('nor does an outer impersonation lend its origin to an actor it did not install', () => {
    const agent = agentActor({ id: 'bot', onBehalfOf: { actorId: 'u-1', actorKind: 'user' } });
    const origin = inRequest(() =>
      impersonate(customer, 'ticket 4821', () =>
        runWithContext(ctxOf({ actor: agent }), () =>
          impersonate(support, 'deeper', () => useContext().actor.onBehalfOf),
        ),
      ),
    );
    expect(origin).toEqual({ actorId: 'bot', actorKind: 'agent' });
  });

  test('a narrowed copy of the borrowed identity still carries it', () => {
    const origin = inRequest(() =>
      impersonate(customer, 'ticket 4821', () =>
        withChildContext({ actor: userActor({ ...useContext().actor, scopes: ['read'] }) }, () =>
          impersonate(support, 'deeper', () => useContext().actor.onBehalfOf),
        ),
      ),
    );
    expect(origin).toEqual({ actorId: 'eng-7', actorKind: 'service' });
  });

  describe('an impersonation inside another', () => {
    const staff = userActor({ id: 'staff-b', orgId: 'org-1' });
    const nested = <T>(fn: () => T): T =>
      inRequest(() =>
        impersonate(staff, 'ticket 1: see the console as staff-b', () =>
          impersonate(customer, 'ticket 1: then as the customer', fn),
        ),
      );

    test('names the person who started it, not the one they were wearing', () => {
      nested(() => {
        const { actor } = useContext();
        expect(actor.onBehalfOf).toEqual({ actorId: 'eng-7', actorKind: 'service' });
        expect(actorLabel(actor)).toBe('service:eng-7→user:cust-99@org-3');
      });
    });

    test('the one in between is on the line that says it began', () => {
      const lines: Record<string, unknown>[] = [];
      const logger = structuredLogger({ writer: (line) => lines.push(JSON.parse(line)) });
      runWithContext(ctxOf({ actor: support, logger }), () =>
        impersonate(staff, 'first', () => impersonate(customer, 'second', () => undefined)),
      );
      expect(lines).toMatchObject([
        { actor: 'service:eng-7→user:staff-b@org-1', reason: 'first', actorId: 'eng-7' },
        {
          actor: 'service:eng-7→user:cust-99@org-3',
          reason: 'second',
          actorId: 'staff-b',
          onBehalfOfId: 'eng-7',
        },
      ]);
    });

    test('ends where it began: the outer identity is back, still on the same record', () => {
      const after = inRequest(() =>
        impersonate(staff, 'outer', () => {
          impersonate(customer, 'inner', () => undefined);
          return actorLabel(useContext().actor);
        }),
      );
      expect(after).toBe('service:eng-7→user:staff-b@org-1');
    });
  });
});
