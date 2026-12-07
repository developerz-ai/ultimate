import { describe, expect, test } from 'bun:test';
import { agentActor, anonymousActor, userActor } from './actor';
import { frozenClock } from './clock';
import {
  ctxOf,
  hasContext,
  parentContext,
  runToCompletion,
  runWithContext,
  throwIfAborted,
  tryUseContext,
  useContext,
  useService,
  withChildContext,
} from './context';
import { structuredLogger } from './logger';
import { remainingBudgetMs } from './request-budget';

describe('request context', () => {
  test('throws X_NO_CONTEXT outside a request', () => {
    expect(hasContext()).toBe(false);
    expect(tryUseContext()).toBeUndefined();
    expect(() => useContext()).toThrow(/X_NO_CONTEXT/);
  });

  test('stays isolated across concurrent async tasks', async () => {
    const observed: string[] = [];

    // Two gates per task, opened by the test in an order no task started in: the interleaving is
    // chosen here, never left to which of three timers a loaded runner fires first.
    const gates = new Map<string, () => void>();
    const gate = (key: string): Promise<void> =>
      new Promise<void>((resolve) => gates.set(key, resolve));
    async function handle(actorId: string): Promise<string> {
      const ctx = ctxOf({ actor: userActor({ id: actorId }), locale: `x-${actorId}` });
      return runWithContext(ctx, async () => {
        await gate(`${actorId}1`);
        // Interleaved on purpose: a leak between tasks shows up right here.
        observed.push(useContext().actor.id);
        await gate(`${actorId}2`);
        expect(useContext().locale).toBe(`x-${actorId}`);
        return useContext().requestId;
      });
    }

    const all = Promise.all([handle('a'), handle('b'), handle('c')]);
    for (const key of ['b1', 'c1', 'b2', 'a1', 'c2', 'a2']) {
      (gates.get(key) ?? expect.unreachable(`gate ${key} never armed`))();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const [first, second, third] = await all;

    // The ORDER is now the test's own (the gates above), so it is asserted exactly: each task pushes
    // the id its OWN ambient context reports, so a leak shows up as a wrong id in a known slot. It
    // used to race three `Bun.sleep`s, and asserting their completion order was the one flaky test
    // in this repo (three PRs, one shard failing then passing on retry) — a set was all it could pin.
    expect(observed).toEqual(['b', 'c', 'a']);
    expect(new Set([first, second, third]).size).toBe(3);
    expect(hasContext()).toBe(false);
  });

  test('child contexts inherit, override, and keep the request id', () => {
    const ctx = ctxOf({ actor: anonymousActor(), locale: 'en', tz: 'UTC' });
    runWithContext(ctx, () => {
      withChildContext({ actor: agentActor({ id: 'mcp-1', scopes: ['post:publish'] }) }, () => {
        const child = useContext();
        expect(child.requestId).toBe(ctx.requestId);
        expect(child.traceId).toBe(ctx.traceId);
        expect(child.actor.kind).toBe('agent');
        expect(child.locale).toBe('en');
      });
      expect(useContext().actor.kind).toBe('anonymous');
    });
  });

  test('ctx.logger carries requestId and traceId on every line', () => {
    const lines: string[] = [];
    const ctx = ctxOf({
      logger: structuredLogger({ level: 'info', writer: (line) => lines.push(line) }),
    });
    runWithContext(ctx, () => {
      ctx.logger.info('published', { postId: 'p1' });
    });
    const entry = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(entry['requestId']).toBe(ctx.requestId);
    expect(entry['traceId']).toBe(ctx.traceId);
    expect(entry['postId']).toBe('p1');
  });

  test('services resolve by name and fail loudly when absent', () => {
    const ctx = ctxOf({ services: { mail: { send: () => true } } });
    runWithContext(ctx, () => {
      expect(useService<{ send: () => boolean }>('mail').send()).toBe(true);
      expect(() => useService('posts')).toThrow(/X_SERVICE_MISSING/);
    });
  });

  test('a service is reachable as ctx.<name>, which is what CtxServices augments', () => {
    // `interface CtxServices { posts: PostsService }` types `ctx.posts`; if the service were only
    // under `ctx.services`, every augmenting app would read `undefined` through a typed property.
    const posts = { byId: () => 'p1' };
    const ctx = ctxOf({ services: { posts } });
    expect((ctx as unknown as { posts: unknown }).posts).toBe(posts);
    expect(ctx.services['posts']).toBe(posts);
  });

  test('a service the boot never installed is undefined on ctx, X_SERVICE_MISSING through useService', () => {
    // Pins the comment on the `...services` spread. `ctx` is a frozen plain object, not a
    // get-trap proxy, so a `CtxServices`-declared service that boot never passed reads
    // `undefined` and its first call is a bare TypeError. Only `useService()` names it.
    const ctx = ctxOf({ services: { mail: { send: () => true } } });
    const posts = ctx as unknown as { posts?: { byId(): string } };
    expect(posts.posts).toBeUndefined();
    expect(() => (posts as { posts: { byId(): string } }).posts.byId()).toThrow(TypeError);
    runWithContext(ctx, () => {
      expect(() => useService('posts')).toThrow(/X_SERVICE_MISSING/);
    });
  });

  test('useService refuses a prototype member rather than handing back Object.prototype', () => {
    // `useService(row.serviceKey)` travels as data. A raw index on a `{}`-prototyped object is
    // never `undefined` for these names, so the guard above it could not see them and the
    // caller's first method call was a bare TypeError several frames away.
    const ctx = ctxOf({ services: { mail: { send: () => true } } });
    runWithContext(ctx, () => {
      for (const name of [
        'constructor',
        'toString',
        'valueOf',
        'hasOwnProperty',
        'isPrototypeOf',
        'propertyIsEnumerable',
        'toLocaleString',
        '__proto__',
      ]) {
        expect(() => useService(name)).toThrow(/X_SERVICE_MISSING/);
      }
    });
  });

  test('a service explicitly installed under a prototype name still resolves', () => {
    // The refusal above must be about OWNERSHIP, not about the name: an app that installs a
    // service called `constructor` gets it back.
    const service = { send: () => true };
    const ctx = ctxOf({ services: { constructor: service } });
    runWithContext(ctx, () => {
      // The type argument is the caller's, exactly as app code writes it: `useService<T>` has no
      // inference site, so leaving it off resolves `T` to `unknown` and the comparison below has
      // nothing to compare against.
      expect(useService<typeof service>('constructor')).toBe(service);
    });
  });

  test('a service may not shadow a context field', () => {
    // An app is free to call a service `logger`; the context's own logger still wins, and the
    // service stays reachable by name. Otherwise naming a service would change what `ctx` means.
    const ctx = ctxOf({ services: { logger: 'not-a-logger', actor: 'not-an-actor' } });
    expect(typeof ctx.logger.info).toBe('function');
    expect(ctx.actor.kind).toBe('anonymous');
    expect(ctx.services['logger']).toBe('not-a-logger');
  });

  test('throwIfAborted surfaces caller disconnects as X_ABORTED', () => {
    const controller = new AbortController();
    const ctx = ctxOf({ signal: controller.signal });
    runWithContext(ctx, () => {
      expect(() => throwIfAborted()).not.toThrow();
      controller.abort();
      expect(() => throwIfAborted()).toThrow(/X_ABORTED/);
    });
  });
});

describe('request-scoped log fields', () => {
  const lineOf = (fn: () => void): Record<string, unknown> => {
    const lines: string[] = [];
    // The level is named: the ambient one is `silent` under the test preload, on purpose.
    const log = structuredLogger({ level: 'info', writer: (line) => lines.push(line) });
    runWithContext(
      ctxOf({
        actor: userActor({ id: 'u-1', orgId: 'org-3' }),
        logger: log,
        role: 'worker',
      }),
      () => {
        useContext().logger.info('event');
        fn();
      },
    );
    return JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
  };

  test('an incident query can scope to a tenant without the app threading it', () => {
    const line = lineOf(() => undefined);
    expect(line['orgId']).toBe('org-3');
    expect(line['actorId']).toBe('u-1');
    expect(line['actorKind']).toBe('user');
    expect(line['role']).toBe('worker');
    expect(line['requestId']).toBeString();
    expect(line['traceId']).toBeString();
  });

  test('carries nothing PII-bearing — no email, no name, no token', () => {
    const line = lineOf(() => undefined);
    expect(Object.keys(line).sort()).toEqual([
      'actorId',
      'actorKind',
      'level',
      'msg',
      'orgId',
      'requestId',
      'role',
      'traceId',
      'ts',
    ]);
  });

  test('omits orgId for an actor that has none, rather than logging undefined', () => {
    const lines: string[] = [];
    // The level is named: the ambient one is `silent` under the test preload, on purpose.
    const log = structuredLogger({ level: 'info', writer: (line) => lines.push(line) });
    runWithContext(ctxOf({ actor: anonymousActor(), logger: log }), () => {
      useContext().logger.info('event');
    });
    expect(JSON.parse(lines[0] ?? '{}')).not.toHaveProperty('orgId');
  });
});

/**
 * The browser-bundle guard for the whole package — including this module — lives in
 * `async-context.test.ts`, beside the seam that owns the defect. What is asserted here is the
 * half that seam must not have changed: the server.
 */
describe('the server path is unchanged by the lazy storage', () => {
  test('resolves the same context object inside the scope, and none outside it', () => {
    const ctx = ctxOf({ locale: 'de-DE' });
    expect(hasContext()).toBe(false);
    const seen = runWithContext(ctx, () => {
      expect(hasContext()).toBe(true);
      return useContext();
    });
    expect(seen).toBe(ctx);
    expect(hasContext()).toBe(false);
    expect(tryUseContext()).toBeUndefined();
  });

  test('propagates across an await, which is the whole reason for AsyncLocalStorage', async () => {
    const ctx = ctxOf({ locale: 'fr-FR' });
    await runWithContext(ctx, async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(useContext().locale).toBe('fr-FR');
    });
  });
});

/**
 * One request, one budget. The comment above `withChildContext`'s `deadlineAt` said a patch may
 * only SHORTEN it and the code was `patch.deadlineAt ?? parent.deadlineAt` — no `Math.min` — so a
 * one-second request budget became a one-hour one inside a child scope, and `remainingBudgetMs`
 * put the extended figure on `x-request-timeout-ms` for the next hop to honour.
 */
describe('a child scope inherits the deadline and can only shorten it', () => {
  const at = (ms: number): number => Date.parse('2026-01-01T00:00:00.000Z') + ms;

  const childDeadline = (
    parentAt: number | undefined,
    patchAt: number | undefined,
  ): number | null =>
    runWithContext(ctxOf(parentAt === undefined ? {} : { deadlineAt: parentAt }), () =>
      withChildContext(patchAt === undefined ? {} : { deadlineAt: patchAt }, () => {
        return useContext().deadlineAt;
      }),
    );

  test('a patch that tries to LENGTHEN the budget is clamped to the parent', () => {
    expect(childDeadline(at(1_000), at(3_600_000))).toBe(at(1_000));
  });

  test('a patch that shortens it wins — a step with its own budget', () => {
    expect(childDeadline(at(1_000), at(250))).toBe(at(250));
  });

  test('no patch inherits the parent', () => {
    expect(childDeadline(at(1_000), undefined)).toBe(at(1_000));
  });

  test('no parent bound means the patch is the only bound', () => {
    expect(childDeadline(undefined, at(500))).toBe(at(500));
  });

  test('neither side bounded stays unbounded', () => {
    expect(childDeadline(undefined, undefined)).toBeNull();
  });

  // A FROZEN clock, not `Date.now()`. The parent's budget here is 1,000ms, so a real clock gives
  // the assertion a one-second window: pause for longer than that between building the context and
  // reading the budget — eight test workers on a loaded runner will — and `remainingBudgetMs`
  // answers `undefined` for an EXPIRED deadline, failing a test that is about clamping. A frozen
  // clock cannot expire, so the only thing left that can fail it is the thing it is testing.
  test('the header the next hop reads carries the clamped budget, not the extended one', () => {
    const clock = frozenClock('2026-08-24T10:00:00.000Z');
    const now = clock.now().getTime();
    runWithContext(ctxOf({ clock, deadlineAt: now + 1_000 }), () => {
      withChildContext({ deadlineAt: now + 3_600_000 }, () => {
        const left = remainingBudgetMs(useContext());
        expect(left).toBeDefined();
        expect(left ?? 0).toBeLessThanOrEqual(1_000);
      });
    });
  });

  // The defect this whole PR is about, in the file that derives a deadline. `Math.min` PROPAGATES
  // NaN, so ONE non-finite side poisons the child too; `remainingBudgetMs` then asks `left >= 1`,
  // gets false, and answers `undefined` — indistinguishable from "no deadline set". The budget
  // header vanishes and the next hop silently uses its own timeout.
  test('a non-finite deadline is refused at the boundary, never propagated by Math.min', () => {
    expect(() => ctxOf({ deadlineAt: Number.NaN })).toThrow('deadlineAt');
    expect(() => ctxOf({ deadlineAt: Number.POSITIVE_INFINITY })).toThrow('deadlineAt');

    const clock = frozenClock('2026-08-24T10:00:00.000Z');
    const parent = ctxOf({ clock, deadlineAt: clock.now().getTime() + 1_000 });
    runWithContext(parent, () => {
      expect(() => withChildContext({ deadlineAt: Number.NaN }, () => undefined)).toThrow(
        'deadlineAt',
      );
    });
  });

  // The guard must not have eaten the legitimate case: no deadline at all is still no deadline,
  // and that is the ONE nullish value `screenDeadline` is allowed to pass through.
  test('an absent deadline is still absent, and still means unbounded', () => {
    expect(ctxOf({}).deadlineAt).toBeNull();
    expect(remainingBudgetMs(ctxOf({}))).toBeUndefined();
  });
});

describe("a child scope's signal composes the parent's", () => {
  test('a patched signal still sees the parent abort — client disconnect and the request timeout', () => {
    // The deadline one line above is merged with `earliest()`; the signal was `patch ?? parent`,
    // so a step that brought its own stopped seeing the request it runs inside end.
    const request = new AbortController();
    const step = new AbortController();
    runWithContext(ctxOf({ signal: request.signal }), () => {
      withChildContext({ signal: step.signal }, () => {
        const child = useContext();
        expect(child.signal.aborted).toBe(false);
        request.abort();
        expect(child.signal.aborted).toBe(true);
        expect(() => throwIfAborted(child)).toThrow(/X_ABORTED/);
      });
    });
  });

  test("the patch's own abort still ends the child, and never the parent", () => {
    const request = new AbortController();
    const step = new AbortController();
    runWithContext(ctxOf({ signal: request.signal }), () => {
      withChildContext({ signal: step.signal }, () => {
        step.abort();
        expect(useContext().signal.aborted).toBe(true);
      });
      expect(useContext().signal.aborted).toBe(false);
    });
  });

  test('a child that patches no signal keeps the very same one', () => {
    const request = new AbortController();
    runWithContext(ctxOf({ signal: request.signal }), () => {
      withChildContext({ locale: 'de' }, () => {
        expect(useContext().signal).toBe(request.signal);
      });
    });
  });
});

describe('parentContext', () => {
  test('a derived context names the one it was derived inside; a root context names none', () => {
    const root = ctxOf({});
    expect(parentContext(root)).toBeUndefined();
    runWithContext(root, () => {
      withChildContext({ actor: userActor({ id: 'u1' }) }, () => {
        const child = useContext();
        expect(parentContext(child)).toBe(root);
        withChildContext({ locale: 'es' }, () => expect(parentContext(useContext())).toBe(child));
      });
      runToCompletion(() => expect(parentContext(useContext())).toBe(root));
    });
  });

  describe('submission', () => {
    test('is absent unless a native submission set it, with no key at all', () => {
      const ctx = ctxOf();
      expect(ctx.submission).toBeUndefined();
      expect('submission' in ctx).toBe(false);
    });

    test('is what the context was built with, and a child scope keeps it', () => {
      const root = ctxOf({ submission: { id: 'AAAAAAAAAAAA' } });
      expect(root.submission).toEqual({ id: 'AAAAAAAAAAAA' });
      runWithContext(root, () => {
        withChildContext({ locale: 'es' }, () => {
          expect(useContext().submission).toEqual({ id: 'AAAAAAAAAAAA' });
        });
        withChildContext({ actor: userActor({ id: 'u1' }) }, () => {
          expect(useContext().submission?.id).toBe('AAAAAAAAAAAA');
        });
      });
    });

    test('a child scope may name the submission it opens, and the parent keeps its own', () => {
      const root = ctxOf({ submission: { id: 'AAAAAAAAAAAA' } });
      runWithContext(root, () => {
        withChildContext({ submission: { id: 'BBBBBBBBBBBB' } }, () => {
          // The patch wins over the parent's: a parent's id taking precedence would read A here.
          expect(useContext().submission?.id).toBe('BBBBBBBBBBBB');
        });
        expect(useContext().submission?.id).toBe('AAAAAAAAAAAA');
      });
      runWithContext(ctxOf(), () => {
        withChildContext({ submission: { id: 'BBBBBBBBBBBB' } }, () => {
          expect(useContext().submission?.id).toBe('BBBBBBBBBBBB');
        });
        expect(useContext().submission).toBeUndefined();
      });
    });

    test('runToCompletion keeps it too: work that outlives the call is the same submission', () => {
      runWithContext(ctxOf({ submission: { id: 'CCCCCCCCCCCC' } }), () => {
        runToCompletion(() => expect(useContext().submission?.id).toBe('CCCCCCCCCCCC'));
      });
    });
  });
});
