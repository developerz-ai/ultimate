// TEST-ONLY. A double click on a rendered form, as a browser with no script lives it: one list of
// cases, held to on the memory store (`form-gate.test.ts`) and Postgres (`form-gate.live.test.ts`).
// What is a NEW post and must run is `form-again-fixture.ts`.

import { describe, expect, test } from 'bun:test';
import { REPLAYED_HEADER, randomHex } from '@ultimat3/core';
import { withReplicaReads } from '@ultimat3/db';
import { setCookie, setRedirect } from '@ultimat3/http';
import { IdempotencyConflictError } from './errors';
import type { FormStore, World } from './form-harness-fixture';
import {
  Broken,
  flashOf,
  formHarness,
  gate,
  landedOn,
  newPost,
  noop,
  Refused,
  until,
} from './form-harness-fixture';
import { mintFormKey } from './form-key';
import { POLL_MAX_MS } from './form-wait';

export function formGateCases(name: string, build: () => Promise<FormStore>): void {
  describe(`a double click on a rendered form — ${name}`, () => {
    const h = formHarness(build);
    const target = (guarded: boolean) => h.target(guarded);
    const post: typeof h.post = (...args) => h.post(...args);

    // --- a concurrent duplicate -------------------------------------------------------------

    test('a double click writes once, and both posts land on the same page', async () => {
      const form = newPost();
      const on = target(true);
      const [first, second] = await Promise.all([post(on, form), post(on, form)]);
      expect(h.world.written).toEqual(['hello']);
      expect([first.status, second.status]).toEqual([303, 303]);
      expect(landedOn(first)).toStartWith('/done/hello-1?');
      expect(landedOn(second)).toBe(landedOn(first));
      for (const answer of [first, second]) {
        expect(flashOf(answer)).toMatchObject({ action: 'sendForm', outcome: 'success' });
      }
    });

    test('five at once write once', async () => {
      const form = newPost();
      const on = target(true);
      const all = await Promise.all(Array.from({ length: 5 }, () => post(on, form)));
      expect(h.world.written).toEqual(['hello']);
      expect(new Set(all.map(landedOn)).size).toBe(1);
    });

    test('a copy sent while the first is still running waits for it: never a refusal', async () => {
      const { held, release } = gate();
      h.world.before = () => held;
      const form = newPost();
      const on = target(true);
      const first = post(on, form);
      let answered = false;
      const second = post(on, form).finally(() => {
        answered = true;
      });
      await until(() => h.looks >= 3);
      expect(answered).toBe(false);
      release();
      expect(landedOn(await second)).toBe(landedOn(await first));
      expect(flashOf(await second)).toMatchObject({ outcome: 'success' });
      expect(h.world.written).toEqual(['hello']);
    });

    test('the browser drops the first post on the second click: it still writes, once', async () => {
      const { held, release } = gate();
      h.world.before = () => held;
      const form = newPost();
      const on = target(true);
      const browser = new AbortController();
      const first = post(on, { ...form, signal: browser.signal }).catch(noop);
      await until(() => h.world.started === 1);
      browser.abort();
      const second = post(on, form);
      await until(() => h.looks > 0);
      release();
      expect(landedOn(await second)).toStartWith('/done/hello-1?');
      await first;
      expect(h.world.written).toEqual(['hello']);
    });

    test('a copy’s landing is read where the first one’s write is: it carries a position too', async () => {
      const form = newPost();
      const on = target(true);
      const wrote: boolean[] = [];
      for (let click = 0; click < 2; click += 1) {
        await withReplicaReads(async (scope) => {
          await post(on, form);
          wrote.push(scope.wrote);
        });
      }
      // This handler writes to an array and not a database, so only the copy marks its scope.
      expect(wrote).toEqual([false, true]);
      expect(h.world.written).toEqual(['hello']);
    });

    // --- one key, two visitors --------------------------------------------------------------

    test('two visitors handed one page: each writes, and each gets the answer to their own', async () => {
      const key = mintFormKey();
      const on = target(false);
      const [one, two] = await Promise.all([
        post(on, { key, browser: randomHex(16) }),
        post(on, { key, browser: randomHex(16) }),
      ]);
      expect(h.world.written).toEqual(['hello', 'hello']);
      expect(landedOn(one)).not.toBe(landedOn(two));
    });

    test('one anonymous browser’s double click writes once', async () => {
      const form = { key: mintFormKey(), browser: randomHex(16) };
      const on = target(false);
      const [first, second] = await Promise.all([post(on, form), post(on, form)]);
      expect(h.world.written).toEqual(['hello']);
      expect(landedOn(second)).toBe(landedOn(first));
    });

    test('an anonymous post that proves no browser is never joined to another', async () => {
      const form = { key: mintFormKey() };
      const on = target(false);
      await Promise.all([post(on, form), post(on, form)]);
      expect(h.world.written).toEqual(['hello', 'hello']);
      expect(h.reserved).toEqual([]);
    });

    test('two members with one key: each writes', async () => {
      const key = mintFormKey();
      const on = target(true);
      await Promise.all([post(on, { key, user: 'u1' }), post(on, { key, user: 'u2' })]);
      expect(h.world.written).toHaveLength(2);
    });

    // --- what the first write changed -------------------------------------------------------

    const changes: readonly (readonly [string, (world: World) => void])[] = [
      ['the policy’s own rule', (now) => (now.open = false)],
      ['the poster’s grants', (now) => (now.grants = [])],
      ['the poster’s org', (now) => (now.org = 'org-b')],
    ];
    for (const [what, change] of changes) {
      test(`the first write changes ${what}: a copy still lands, sent during it or after`, async () => {
        const { held, release } = gate();
        h.world.before = () => held;
        h.world.after = () => change(h.world);
        const form = newPost();
        const on = target(true);
        const first = post(on, form);
        const during = post(on, form);
        await until(() => h.looks > 0);
        release();
        const landed = landedOn(await first);
        expect(landed).toStartWith('/done/hello-1?');
        expect(landedOn(await during)).toBe(landed);
        expect(landedOn(await post(on, form))).toBe(landed);
        expect(h.world.written).toEqual(['hello']);
      });
    }

    // --- what is never held back ------------------------------------------------------------

    test('a form edited after a refusal is sent: the same key, other content', async () => {
      const form = newPost({ title: 'x' });
      const on = target(true);
      const refused = await post(on, form);
      expect(flashOf(refused)).toMatchObject({ outcome: 'refusal', code: 'X_INPUT_INVALID' });
      const sent = await post(on, { ...form, title: 'xx' });
      expect(landedOn(sent)).toStartWith('/done/xx-1?');
    });

    test('an accepted form edited and sent again is sent', async () => {
      const form = newPost();
      const on = target(true);
      await post(on, form);
      await post(on, { ...form, title: 'other' });
      expect(h.world.written).toEqual(['hello', 'other']);
    });

    test('a refused form sent again unchanged is asked again, not told the old refusal', async () => {
      const form = newPost();
      const on = target(true);
      h.world.before = () => Promise.reject(new Refused());
      expect(flashOf(await post(on, form))).toMatchObject({ code: 'X_NOT_FOUND' });
      h.world.before = () => Promise.resolve();
      expect(landedOn(await post(on, form))).toStartWith('/done/hello-1?');
    });

    test('a copy waiting on a post that then fails is sent itself', async () => {
      const { held, release } = gate();
      let runs = 0;
      h.world.before = async () => {
        runs += 1;
        if (runs > 1) return;
        await held;
        throw new Broken();
      };
      const form = newPost();
      const on = target(true);
      const first = post(on, form);
      await until(() => runs === 1);
      const second = post(on, form);
      await until(() => h.looks > 0);
      release();
      expect((await first).status).toBe(500);
      expect(landedOn(await second)).toStartWith('/done/hello-1?');
      expect(h.world.written).toEqual(['hello']);
    });

    test('a conflict the handler itself throws is its answer, never taken for a copy’s wait', async () => {
      h.world.before = () => Promise.reject(new IdempotencyConflictError('its own', 'in-flight'));
      const answer = await post(target(true), newPost({ lost: true }));
      expect(answer.status).toBe(409);
      expect(h.world.started).toBe(1);
    });

    test('two renders of one form are two submissions', async () => {
      const on = target(true);
      await Promise.all([post(on, newPost()), post(on, newPost())]);
      expect(h.world.written).toEqual(['hello', 'hello']);
    });

    test('no key: both run, and the store is never asked', async () => {
      const on = target(true);
      await Promise.all([post(on, { user: 'u1' }), post(on, { user: 'u1' })]);
      expect(h.world.written).toEqual(['hello', 'hello']);
      expect(h.reserved).toEqual([]);
    });

    // --- what a landing cannot repeat -------------------------------------------------------

    test('a handler’s own redirect is where the copy lands too', async () => {
      h.world.after = () => setRedirect('/next?x=1');
      const form = newPost();
      const on = target(true);
      const [first, second] = await Promise.all([post(on, form), post(on, form)]);
      expect(landedOn(first)).toStartWith('/next?x=1&');
      expect(landedOn(second)).toBe(landedOn(first));
    });

    test('an answer that sets a cookie is given again by running, not without its cookie', async () => {
      h.world.after = () => setCookie('session', `s${h.world.written.length}`);
      const form = newPost();
      const on = target(true);
      const all = await Promise.all([post(on, form), post(on, form)]);
      for (const answer of all) {
        expect(answer.headers.getSetCookie().some((one) => one.startsWith('session='))).toBe(true);
      }
      expect(h.world.written).toHaveLength(2);
      // Nothing of it rests: the record is gone with the run.
      expect(await h.under.store.get(h.reserved[0] ?? '')).toBeUndefined();
    });

    test('an address that may not rest is not kept', async () => {
      h.world.after = () => setRedirect('/reset?token=abc');
      await post(target(true), newPost());
      expect(h.reserved).toHaveLength(1);
      expect(await h.under.store.get(h.reserved[0] ?? '')).toBeUndefined();
    });

    // --- the copy says what it is, and nothing waits for ever -------------------------------

    test('a copy is told it was a copy; the first is not', async () => {
      const form = newPost();
      const on = target(true);
      const [first, copy] = [await post(on, form), await post(on, form)];
      expect(flashOf(first)).toEqual({ action: 'sendForm', outcome: 'success' });
      expect(first.headers.get(REPLAYED_HEADER)).toBe('0');
      expect(flashOf(copy)).toEqual({ action: 'sendForm', outcome: 'success', repeated: true });
      expect(copy.headers.get(REPLAYED_HEADER)).toBe('1');
    });

    test('a store that cannot keep the record costs the visitor nothing', async () => {
      h.world.settles = false;
      const answer = await post(target(true), newPost());
      expect(answer.status).toBe(303);
      expect(landedOn(answer)).toStartWith('/done/hello-1?');
    });

    test('a copy of a post that outlives the request is given up at the deadline, as it is', async () => {
      const { held, release } = gate();
      h.world.before = () => held;
      const form = newPost();
      const on = target(true);
      const answers = await Promise.all([post(on, form, 300), post(on, form, 300)]);
      expect(answers.map((one) => one.status)).toEqual([504, 504]);
      expect(h.world.started).toBe(1);
      release();
      await until(() => h.ended === 1);
      // It was accepted after all, and the visitor pressing again learns so.
      expect(landedOn(await post(on, form))).toStartWith('/done/hello-1?');
      expect(h.world.written).toEqual(['hello']);
    });

    test('a copy whose own request is over never runs, whatever becomes of the first', async () => {
      const { held, release } = gate();
      h.world.before = async () => {
        await held;
        throw new Broken();
      };
      const form = newPost();
      const on = target(true);
      const answers = await Promise.all([post(on, form, 200), post(on, form, 200)]);
      expect(answers.map((one) => one.status)).toEqual([504, 504]);
      release();
      await until(() => h.ended === 1);
      // real-clock: a copy still waiting would look within one interval more, and then run.
      await Bun.sleep(POLL_MAX_MS + 150);
      expect(h.world.started).toBe(1);
    });

    test('the store fails one look at an accepted post: the copy lands there all the same', async () => {
      const form = newPost();
      const on = target(true);
      const first = landedOn(await post(on, form));
      h.world.look = () => {
        h.world.look = () => Promise.resolve();
        return Promise.reject(new Broken());
      };
      expect(landedOn(await post(on, form))).toBe(first);
      expect(h.world.written).toEqual(['hello']);
    });

    test('the record names neither what was typed nor who typed it', async () => {
      // Neither word can be spelt in hex, which is what a digest is: `ada` was, one run in a hundred.
      await post(target(true), newPost({ title: 'my secret words', user: 'wynton' }));
      const key = h.reserved[0] ?? '';
      const rests = JSON.stringify([key, (await h.under.store.get(key))?.requestHash]);
      expect(key).toStartWith('["form","sendForm",');
      expect(rests).not.toContain('secret');
      expect(rests).not.toContain('wynton');
    });
  });
}
