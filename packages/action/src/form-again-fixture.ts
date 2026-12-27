// TEST-ONLY. The same form sent again when that means something new: every case counts the WRITES,
// never the page alone, for a write that never ran and was answered as accepted looks just like one
// that did. Run on the memory store and on Postgres, beside `form-gate-fixture.ts`.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { installLogSink, randomHex } from '@ultimat3/core';
import { COPY_MS } from './form-gate';
import type { FormStore } from './form-harness-fixture';
import {
  Broken,
  flashOf,
  formHarness,
  gate,
  landedOn,
  newPost,
  noop,
  until,
} from './form-harness-fixture';
import { mintFormKey } from './form-key';
import {
  configureIdempotency,
  DEFAULT_IDEMPOTENCY_CONFIG,
  getIdempotencyStore,
  idempotencyCeilingMs,
  installIdempotencyStore,
} from './idempotency';
import { leaseFor } from './idempotency-lease';

const LATER_MS = COPY_MS + 1_000;
/** Copies of one post that may wait: spelled out, so that raising it is a decision here too. */
const WAITING = 4;

export function formAgainCases(name: string, build: () => Promise<FormStore>): void {
  describe(`a rendered form sent again — ${name}`, () => {
    const h = formHarness(build);
    afterEach(() => configureIdempotency(DEFAULT_IDEMPOTENCY_CONFIG));

    test('a refusal that was returned, not thrown: fixed and sent again, the order is written', async () => {
      const form = newPost();
      const on = h.target(true);
      h.world.refuses = '/checkout?problem=card';
      expect(landedOn(await h.post(on, form))).toStartWith('/checkout?problem=card&');
      expect(h.world.written).toEqual([]);
      h.world.refuses = undefined;
      await h.under.age(LATER_MS);
      expect(landedOn(await h.post(on, form))).toStartWith('/done/hello-1?');
      expect(h.world.written).toEqual(['hello']);
    });

    test('publish, withdraw, publish again from the first page: published twice', async () => {
      const [publish, withdraw] = [newPost(), newPost({ title: 'withdraw' })];
      const on = h.target(true);
      await h.post(on, publish);
      await h.under.age(LATER_MS);
      await h.post(on, withdraw);
      await h.post(on, publish);
      expect(h.world.written).toEqual(['hello', 'withdraw', 'hello']);
    });

    test('the org switched in another tab: the other org gets its write, at once', async () => {
      const form = newPost();
      const on = h.target(true);
      await h.post(on, form);
      h.world.org = 'org-b';
      const [first, second] = await Promise.all([h.post(on, form), h.post(on, form)]);
      expect(h.world.orgs).toEqual(['org-a', 'org-b']);
      expect(landedOn(first)).toStartWith('/done/hello-2?');
      expect(landedOn(second)).toBe(landedOn(first));
    });

    test('a copy from another org that waited on the first runs too', async () => {
      const { held, release } = gate();
      h.world.before = () => held;
      const form = newPost();
      const on = h.target(true);
      const first = h.post(on, form);
      await until(() => h.world.started === 1);
      h.world.org = 'org-b';
      const second = h.post(on, form);
      await until(() => h.looks > 0);
      h.world.org = 'org-a';
      release();
      await Promise.all([first, second]);
      expect(h.world.orgs).toEqual(['org-a', 'org-b']);
    });

    test('an org the first write moves the person to, and goes on: a click in between is a copy', async () => {
      const { held, release } = gate();
      h.world.before = () => {
        // Committed early: the person is in the new org while the handler still has work to do.
        h.world.org = 'org-new';
        return held;
      };
      const form = newPost();
      const on = h.target(true);
      const first = h.post(on, form);
      await until(() => h.world.org === 'org-new');
      const second = h.post(on, form);
      await until(() => h.looks > 0);
      release();
      expect(landedOn(await second)).toBe(landedOn(await first));
      // Told apart from a switch in another tab by nothing at all: that one is the stated limit.
      expect(h.world.written).toEqual(['hello']);
    });

    for (const [how, session] of [
      ['hangs', () => new Promise<never>(() => undefined)],
      ['fails', () => Promise.reject(new Broken())],
    ] as const) {
      test(`the session read after the write ${how}: the visitor lands, and the first org is kept`, async () => {
        const form = newPost();
        const on = h.target(true);
        h.world.after = () => {
          h.world.session = session;
        };
        const first = await h.post(on, form, 4_000);
        expect(landedOn(first)).toStartWith('/done/hello-1?');
        h.world.session = undefined;
        h.world.after = noop;
        expect(flashOf(await h.post(on, form))).toMatchObject({ repeated: true });
        h.world.org = 'org-b';
        await h.post(on, form);
        expect(h.world.orgs).toEqual(['org-a', 'org-b']);
      });
    }

    test('each later post is one post again: a double click on it writes once', async () => {
      const form = newPost();
      const on = h.target(true);
      for (const times of [1, 2, 3]) {
        const [first, second] = await Promise.all([h.post(on, form), h.post(on, form)]);
        expect(h.world.written).toHaveLength(times);
        expect(landedOn(second)).toBe(landedOn(first));
        await h.under.age(LATER_MS);
      }
    });

    test('as often as a person likes: none is swallowed, past every record kept too', async () => {
      const form = newPost();
      const on = h.target(true);
      for (let times = 1; times <= 20; times += 1) {
        await h.post(on, form);
        await h.under.age(LATER_MS);
      }
      expect(h.world.written).toHaveLength(20);
    });

    test('a post past the limit costs the store a handful, however many came before it', async () => {
      const form = newPost();
      const on = h.target(true, { limit: 8, windowMs: 60_000 });
      for (let times = 1; times <= 8; times += 1) {
        await h.post(on, form);
        await h.under.age(LATER_MS);
      }
      expect(h.world.written).toHaveLength(8);
      const before = h.reserved.length + h.looks;
      expect(flashOf(await h.post(on, form))).toMatchObject({
        outcome: 'refusal',
        code: 'X_RATE_LIMITED',
      });
      expect(h.reserved.length + h.looks - before).toBeLessThanOrEqual(6);
      expect(h.world.written).toHaveLength(8);
    });

    test('a second click that comes late, but not that late, is still a copy', async () => {
      const form = newPost();
      const on = h.target(true);
      await h.post(on, form);
      await h.under.age(COPY_MS - 2_000);
      expect(flashOf(await h.post(on, form))).toMatchObject({ repeated: true });
      expect(h.world.written).toEqual(['hello']);
    });

    test('the seconds count from when the post settled, not from when it began', async () => {
      const { held, release } = gate();
      h.world.before = () => held;
      const form = newPost();
      const on = h.target(true);
      const first = h.post(on, form);
      await until(() => h.world.started === 1);
      await h.under.age(LATER_MS * 2);
      release();
      await first;
      expect(flashOf(await h.post(on, form))).toMatchObject({ repeated: true });
      await h.under.age(LATER_MS);
      await h.post(on, form);
      expect(h.world.written).toEqual(['hello', 'hello']);
    });

    test('a copy that was already waiting is answered, however late it looks', async () => {
      const { held, release } = gate();
      const slow = gate();
      h.world.before = () => held;
      const form = newPost();
      const on = h.target(true);
      const first = h.post(on, form);
      await until(() => h.world.started === 1);
      h.world.look = () => slow.held;
      const second = h.post(on, form);
      await until(() => h.looks > 0);
      release();
      await first;
      // Its look at the store hangs for longer than a new post would be taken for a copy.
      await h.under.age(LATER_MS * 3);
      slow.release();
      expect(landedOn(await second)).toBe(landedOn(await first));
      expect(h.world.written).toEqual(['hello']);
    });

    test('a store that cannot tell a lost run holds no form: both run, and it is said once', async () => {
      const { endLost: _none, ...old } = getIdempotencyStore();
      installIdempotencyStore(old);
      const lines: string[] = [];
      const uninstall = installLogSink((line) => {
        lines.push(line);
      });
      try {
        const form = newPost();
        const on = h.target(true);
        await Promise.all([h.post(on, form), h.post(on, form)]);
      } finally {
        uninstall();
      }
      expect(h.world.written).toEqual(['hello', 'hello']);
      expect(h.reserved).toEqual([]);
      expect(lines.filter((line) => line.includes('action.form-key.store-unfit'))).toHaveLength(1);
    });

    // --- a run whose process died -------------------------------------------------------------

    const LEASE_MS = leaseFor(idempotencyCeilingMs());
    /** A post whose handler says nothing more: killed, as its record sees it, until `wake`. */
    const silent = async (form: ReturnType<typeof newPost>) => {
      const { held, release } = gate();
      h.world.before = () => held;
      const first = h.post(h.target(true), form);
      await until(() => h.world.started === 1);
      h.world.before = () => Promise.resolve();
      return { first, wake: release };
    };

    test('a lost post holds its form until the lease ends, then the next press writes', async () => {
      const form = newPost();
      const { first, wake } = await silent(form);
      await h.under.age(LEASE_MS - 3_000);
      const early = await h.post(h.target(true), form, 300);
      expect(early.status).toBe(504);
      expect(h.world.started).toBe(1);
      await h.under.age(4_000);
      const all = await Promise.all([h.post(h.target(true), form), h.post(h.target(true), form)]);
      for (const answer of all) expect(landedOn(answer)).toStartWith('/done/hello-1?');
      expect(h.world.written).toEqual(['hello']);
      // It was only slow. Its write is a second one, and its record is no longer its own to touch.
      wake();
      expect((await first).status).toBe(303);
      expect(landedOn(await h.post(h.target(true), form))).toStartWith('/done/hello-1?');
      expect(h.world.written).toEqual(['hello', 'hello']);
    });

    test('a pod with a lower ceiling does not judge another’s run by its own', async () => {
      const form = newPost();
      const { first, wake } = await silent(form);
      configureIdempotency({ scope: 'process', ceilingMs: 1 });
      await h.under.age(LEASE_MS - 3_000);
      const copy = h.post(h.target(true), form);
      await until(() => h.looks > 0);
      wake();
      expect(landedOn(await copy)).toBe(landedOn(await first));
      expect(h.world.written).toEqual(['hello']);
    });

    test('a run past its ceiling keeps the form while it may still be going', async () => {
      configureIdempotency({ scope: 'process', ceilingMs: 50 });
      const form = newPost();
      const { first, wake } = await silent(form);
      expect((await first).status).toBe(504);
      expect((await h.post(h.target(true), form, 300)).status).toBe(504);
      expect(h.world.started).toBe(1);
      await h.under.age(leaseFor(50) + 1_000);
      expect((await h.post(h.target(true), form)).status).toBe(303);
      expect(h.world.written).toEqual(['hello']);
      wake();
    });

    // --- a copy nobody waits for ----------------------------------------------------------------

    /** Passed by the test, below, and no other timer's delay. */
    const DEADLINE_MS = 9_876;

    for (const at of ['look', 'reserved'] as const) {
      for (const [how, timeoutMs] of [
        ['its client hangs up', 10_000],
        ['its deadline passes', DEADLINE_MS],
      ] as const) {
        test(`the first is refused, and ${how} at the copy’s ${at}: the copy never writes`, async () => {
          const { held, release } = gate();
          const on = h.target(true);
          h.world.before = async () => {
            await held;
            throw new Broken();
          };
          const form = newPost();
          const first = h.post(on, form);
          await until(() => h.world.started === 1);
          h.world.before = () => Promise.resolve();
          const tab = new AbortController();
          const timers = spyOn(globalThis, 'setTimeout');
          const copy = h.post(on, { ...form, signal: tab.signal }, timeoutMs).catch(noop);
          await until(() => h.looks > 0);
          const passDeadline = timers.mock.calls.find(([, ms]) => ms === DEADLINE_MS)?.[0];
          timers.mockRestore();
          // The very await in which its request ends, and which then answers "yours to run".
          const reached = gate();
          const stuck = gate();
          h.world[at] = async () => {
            reached.release();
            await stuck.held;
          };
          // Held before the first is gone: a look already on its way may find it gone, and there is
          // no other look then.
          if (at === 'look') await reached.held;
          release();
          await first;
          await reached.held;
          const { ended } = h;
          if (timeoutMs !== DEADLINE_MS) tab.abort();
          else {
            expect(passDeadline).toBeFunction();
            passDeadline?.();
            expect((await copy)?.status).toBe(504);
          }
          stuck.release();
          await copy;
          if (at === 'reserved') await until(() => h.ended > ended);
          expect(h.world.started).toBe(1);
          expect(h.world.written).toEqual([]);
          h.world[at] = () => Promise.resolve();
          expect((await h.post(on, form)).status).toBe(303);
          expect(h.world.written).toEqual(['hello']);
        });
      }
    }

    test('one look that fails says nothing about the first: the copy looks again, and lands', async () => {
      const { held, release } = gate();
      h.world.before = () => held;
      const form = newPost();
      const on = h.target(true);
      const first = h.post(on, form);
      await until(() => h.world.started === 1);
      let failed = 0;
      h.world.look = () => {
        failed += 1;
        return failed <= 2 ? Promise.reject(new Broken()) : Promise.resolve();
      };
      const copy = h.post(on, form);
      await until(() => failed > 2);
      release();
      expect(landedOn(await copy)).toBe(landedOn(await first));
      expect(h.world.written).toEqual(['hello']);
    });

    // --- a crowd ------------------------------------------------------------------------------

    test('a crowd of copies meets the limit; a few wait, and share one look at the store', async () => {
      const { held, release } = gate();
      h.world.before = () => held;
      const form = newPost();
      const on = h.target(true, { limit: 3, windowMs: 60_000 });
      let open = 0;
      const all = Array.from({ length: 40 }, () => {
        open += 1;
        return h.post(on, form).finally(() => {
          open -= 1;
        });
      });
      await until(() => open <= 3 + WAITING);
      expect(h.world.started).toBeLessThanOrEqual(3);
      const before = h.looks;
      await until(() => h.looks >= before + 2);
      // Four polls would have looked at least eight times in the time one looks twice.
      expect(h.looks).toBeLessThan(before + 2 * WAITING);
      release();
      const codes = (await Promise.all(all)).map((one) => flashOf(one));
      const refused = codes.filter((flash) => flash?.outcome === 'refusal');
      expect(refused.length).toBeGreaterThanOrEqual(40 - 3 - WAITING);
      expect(h.world.written.length).toBeLessThanOrEqual(3);
    });

    test('the first copy to wait hangs up: the others still land', async () => {
      const { held, release } = gate();
      h.world.before = () => held;
      const form = newPost();
      const on = h.target(true);
      const first = h.post(on, form);
      await until(() => h.world.started === 1);
      const tab = new AbortController();
      const gone = h.post(on, { ...form, signal: tab.signal }).catch(noop);
      await until(() => h.looks > 0);
      const stays = h.post(on, form);
      tab.abort();
      await gone;
      release();
      expect(landedOn(await stays)).toBe(landedOn(await first));
      expect(h.world.written).toEqual(['hello']);
    });

    // --- a key nobody minted --------------------------------------------------------------------

    test('an invented key turns nothing on: no record, and both run, as with none', async () => {
      const real = mintFormKey();
      const other = mintFormKey();
      const invented = [
        `${randomHex(16)}.${real.slice(33)}`,
        `${real.slice(0, 33)}${other.slice(33)}`,
        `${real.slice(0, -1)}${real.endsWith('0') ? '1' : '0'}`,
        `${randomHex(16)}.h1:00000000:${randomHex(16)}`,
      ];
      const on = h.target(true);
      for (const key of invented) await h.post(on, newPost({ key }));
      expect(h.reserved).toEqual([]);
      expect(h.world.written).toHaveLength(invented.length);
      await h.post(on, newPost({ key: real }));
      expect(h.reserved).toHaveLength(1);
    });
  });
}
