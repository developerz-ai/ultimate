// The verdicts of `contract-diff` held against the wire. `diff-schema-proof.test.ts` compares
// schemas, and an answer has more in it than its schema: the header that turns a text into a
// `Date`, the envelope round an entity's row, the variant that read a value and dropped a member.
// So nothing is modelled here: two real actions one edit apart, action's own route on HTTP's own
// pipeline, and the client of the OLD one calling the NEW one.

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { action, resetActions, toRoute } from '@ultimat3/action';
import { registerAction } from '@ultimat3/action/loader';
import { isJsonObject, userActor } from '@ultimat3/core';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import type { Manifest } from '@ultimat3/manifest';
import { buildManifest, diffManifest, frameworkSources } from '@ultimat3/manifest';
import { allow } from '@ultimat3/policy';
import { type AnySchema, t } from '@ultimat3/schema';
import {
  AT,
  edited,
  NAMES,
  objectSpec,
  promised,
  type Random,
  ROW,
  type Spec,
  schemaOf,
  seeded,
  valueFor,
} from './verify-contract-wire-fixture';

afterAll(resetActions);
afterEach(() => {
  const other = [...refused].filter((code) => !/^X_(IN|OUT)PUT_INVALID$/.test(code));
  expect(other).toEqual([]);
});

const BASE = 'http://dev.test';
/**
 * Every refusal met. Anything but the two a schema makes is this file's own mistake: a rate limit
 * once stood in for "no answer to read", and 340 of 350 pairs proved nothing.
 */
const refused = new Set<string>();
const NOTHING: Spec = { k: 'object', members: {}, loose: '' };
const config = defineHttpConfig({ rateLimit: { enabled: false } });

/** One build of an app: its manifest, its server, and the client a page of that build holds. */
function build(input: AnySchema, output: AnySchema, answer: (read: unknown) => unknown) {
  resetActions();
  const target = registerAction(
    'send',
    action({
      input,
      output,
      policy: allow('any'),
      handle: ({ input: read }) => answer(read) as never,
    }),
  );
  const manifest: Manifest = buildManifest(
    frameworkSources({ app: { name: 'wire', version: '1.0.0' } }),
  );
  const route = toRoute(target);
  const server = httpServer({
    routes: [route],
    config,
    hooks: { authenticate: () => userActor({ id: 'u1' }) },
  });
  const send = async (url: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set('origin', BASE);
    const response = await server.fetch(new Request(url, { ...init, headers }));
    if (!response.ok) refused.add((await response.clone().json()).code);
    return response;
  };
  const client = (fetch: typeof send) => target.client({ baseUrl: BASE, fetch });
  return { manifest, send, client, url: `${BASE}${route.path}` };
}

const JSON_BODY = { 'content-type': 'application/json' };
const takes = async (app: ReturnType<typeof build>, body: object): Promise<boolean> =>
  (await app.send(app.url, { method: 'POST', headers: JSON_BODY, body: JSON.stringify(body) })).ok;

/** Said at all: refused, or told as what the next major refuses. */
const told = (before: Manifest, after: Manifest): boolean => {
  const diff = diffManifest(before, after);
  return diff.hasBreaking || (diff.deferred ?? []).length > 0;
};

/** Whether everything the old reader held is still there, and still the same kind of thing. */
function keeps(was: unknown, now: unknown, spec: Spec): boolean {
  if (spec.k === 'any') return true;
  if (spec.k === 'union') {
    const arm = spec.arms.find((one) => promised(was, one, 'typed'));
    return arm === undefined || keeps(was, now, arm);
  }
  if (was instanceof Date) return now instanceof Date && now.getTime() === was.getTime();
  if (Array.isArray(was)) {
    if (spec.k !== 'list') return keeps(was, now, 'of' in spec ? spec.of : { k: 'any' });
    return Array.isArray(now) && was.every((one, at) => keeps(one, now[at], spec.of));
  }
  if (!isJsonObject(was)) return was === now;
  if (!isJsonObject(now)) return false;
  return Object.entries(was).every(([name, member]) => {
    const inner = spec.k === 'object' ? spec.members[name] : 'of' in spec ? spec.of : undefined;
    return Object.hasOwn(now, name) && (inner === undefined || keeps(member, now[name], inner));
  });
}

interface Tally {
  readonly missed: string[];
  passed: number;
  broken: number;
}

/** `PAIRS` edits of a random schema, a few values each: every break has to have been told. */
async function compared(
  seed: number,
  pairs: number,
  rows: boolean,
  breaks: (
    random: Random,
    before: Spec,
    after: Spec,
  ) => Promise<{ readonly told: boolean; readonly how: string | undefined }>,
): Promise<Tally> {
  const random = seeded(seed);
  const tally: Tally = { missed: [], passed: 0, broken: 0 };
  for (let pair = 0; pair < pairs; pair += 1) {
    const before = objectSpec(random, 3);
    const after = edited(random, before, 3, rows);
    const { told: said, how } = await breaks(random, before, after);
    if (!said) tally.passed += 1;
    if (how === undefined) continue;
    tally.broken += 1;
    if (!said) tally.missed.push(`${JSON.stringify(before)} -> ${JSON.stringify(after)}: ${how}`);
  }
  return tally;
}

const PAIRS = 350;
const VALUES = 6;

describe('contract-diff · no break on the wire goes untold', () => {
  test('an answer: what a client built yesterday gets from the server of today', async () => {
    const tally = await compared(1, PAIRS, true, async (random, before, after) => {
      let value: unknown;
      const [input, answer] = [schemaOf(NOTHING), () => value];
      const old = build(input, schemaOf(before), answer);
      const now = build(input, schemaOf(after), answer);
      let how: string | undefined;
      for (let run = 0; run < VALUES && how === undefined; run += 1) {
        value = valueFor(random, [after, before]);
        // Every other client reads the body, where the old document says it is.
        let body: unknown;
        let refusal: unknown;
        const typed = await old
          .client(async (url, init) => {
            const response = await now.send(url, init);
            if (response.ok) body = await response.clone().json();
            return response;
          })({})
          .catch((error: unknown) => {
            refusal = error;
          });
        // The handler answered what today's own schema refuses: no answer to read.
        if (body === undefined) continue;
        if (refusal !== undefined) {
          how = `the old client refused ${JSON.stringify(body)}: ${String(refusal)}`;
          break;
        }
        const was = await old
          .client(old.send)({})
          .catch(() => undefined);
        const under = old.manifest.actions[0]?.records === true && isJsonObject(body);
        const bare = under && isJsonObject(body) ? body['data'] : body;
        if (!promised(typed, before, 'typed')) how = `typed ${JSON.stringify(typed)}`;
        else if (!promised(bare, before, 'body')) how = `body ${JSON.stringify(body)}`;
        else if (was !== undefined && !keeps(was, typed, before)) {
          how = `${JSON.stringify(was)}, then ${JSON.stringify(typed)}`;
        }
      }
      return { told: told(old.manifest, now.manifest), how };
    });
    expect(tally.missed.slice(0, 3)).toEqual([]);
    expect(tally.passed).toBeGreaterThan(PAIRS / 10);
    expect(tally.broken).toBeGreaterThan(PAIRS / 8);
  }, 60_000);

  test('an input: what yesterday’s caller sends, as JSON and as a form', async () => {
    const tally = await compared(2, PAIRS, false, async (random, before, after) => {
      let read: unknown;
      const answer = (input: unknown): unknown => {
        read = input;
        return {};
      };
      const old = build(schemaOf(before), schemaOf(NOTHING), answer);
      const now = build(schemaOf(after), schemaOf(NOTHING), answer);
      const reads = async (app: typeof old, init: RequestInit): Promise<unknown> => {
        read = undefined;
        await app.send(app.url, { method: 'POST', ...init });
        return read;
      };
      let how: string | undefined;
      for (let run = 0; run < VALUES && how === undefined; run += 1) {
        const form = run % 2 === 1;
        const value = form ? fields(random) : valueFor(random, [before, after]);
        const sent: unknown = JSON.parse(JSON.stringify(value));
        // A form is text by nature; a JSON caller writes what yesterday's document asks for.
        if (!form && !promised(sent, before, 'sent')) continue;
        const init: RequestInit = form
          ? {
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams(value as Record<string, string>).toString(),
            }
          : { headers: JSON_BODY, body: JSON.stringify(value) };
        const was = await reads(old, init);
        if (was === undefined) continue;
        const is = await reads(now, init);
        if (!means(was, is, before, after)) {
          how = `${form ? 'form' : 'json'} ${JSON.stringify([value, was, is])}`;
        }
      }
      return { told: told(old.manifest, now.manifest), how };
    });
    expect(tally.missed.slice(0, 3)).toEqual([]);
    expect(tally.passed).toBeGreaterThan(PAIRS / 10);
    expect(tally.broken).toBeGreaterThan(PAIRS / 8);
  }, 60_000);

  // The parser stops looking for undeclared keys at a record, and drops one below it, though the
  // document forbids it. The verdict goes by the document: whether anybody sent it, no one can know.
  test("known gap: a member declared inside a record's objects may refuse a caller, untold", async () => {
    const lines = (extra: Readonly<Record<string, AnySchema>>) =>
      t.object({ lines: t.record(t.object({ sku: t.string, ...extra })) });
    const old = build(lines({}), t.object({}), () => ({}));
    const now = build(lines({ note: t.optional(t.string) }), t.object({}), () => ({}));
    const body = { lines: { x: { sku: 'a', note: 5 } } };
    expect([await takes(old, body), await takes(now, body)]).toEqual([true, false]);
    expect(told(old.manifest, now.manifest)).toBe(false);
  });

  // The same in a plain union: a member any variant declares is one the parser knows.
  test('known gap: a member another variant declares may refuse a caller, untold', async () => {
    const [a, b] = [t.object({ k: t.literal('a') }), t.object({ k: t.literal('b') })];
    const two = (first: AnySchema) =>
      t.object({ at: t.union(first, b.extend({ y: t.optional(t.string) })) });
    const old = build(two(a), t.object({}), () => ({}));
    const now = build(two(a.extend({ y: t.optional(t.number) })), t.object({}), () => ({}));
    const body = { at: { k: 'a', y: 'sent' } };
    expect([await takes(old, body), await takes(now, body)]).toEqual([true, false]);
    expect(told(old.manifest, now.manifest)).toBe(false);
  });

  // was: "the two the schemas could not show"
  test('the two the schemas could not show: an instant', async () => {
    const { client, manifest } = build(t.object({}), t.object({ at: t.string }), () => ({}));
    const dated = build(t.object({}), t.object({ at: t.date }), () => ({ at: new Date(AT) }));
    expect(await client(dated.send)({})).toEqual({ at: new Date(AT) });
    expect(told(manifest, dated.manifest)).toBe(true);
  });

  test('and an entity row, where a hand-written object with its members was', async () => {
    const answer = () => ROW;
    // `min(0)`: an entity's text may be empty, so nothing but the envelope moves here.
    const plain = build(t.object({}), t.object({ id: t.uuid, title: t.string.min(0) }), answer);
    const row = build(t.object({}), schemaOf({ k: 'row' }), answer);
    const bodies = [plain, row].map(async (app) =>
      (await app.send(app.url, { method: 'POST', body: '{}', headers: JSON_BODY })).json(),
    );
    const [bare, enveloped] = await Promise.all(bodies);
    expect(bare).toEqual(ROW);
    expect(enveloped).toMatchObject({ data: ROW, records: expect.anything() });
    // The typed client takes the envelope off, so only who reads the body met it.
    expect(await plain.client(row.send)({})).toEqual(ROW);
    const moved = (was: Manifest, now: Manifest): readonly string[] => {
      const { breaking, deferred = [] } = diffManifest(was, now);
      return [...breaking, ...deferred].map((change) => change.detail);
    };
    const envelope = [expect.stringContaining('{ data, records }')];
    expect(moved(plain.manifest, row.manifest)).toEqual(envelope);
    expect(moved(row.manifest, plain.manifest)).toEqual(envelope);
  });
});

/** What a form sends: text, whatever the field means. */
const fields = (random: Random): Record<string, string> =>
  Object.fromEntries(
    NAMES.filter(() => random() < 0.8).map((name) => [
      name,
      ['x', '1', 'y', 'true', AT][Math.floor(random() * 5)] ?? 'x',
    ]),
  );

/**
 * Whether the handler is told what it was told. A node retyped by its author is read the new way on
 * purpose (`t.date` to `t.string`); a union has to go on reading a value by the arm that read it.
 */
function means(was: unknown, is: unknown, before: Spec, after: Spec): boolean {
  // Handed on as it was is the same value, whichever arm took it.
  if (Bun.deepEquals(was, is)) return true;
  if (typeof was !== 'object' || was === null) return false;
  if (before.k === 'union' || after.k === 'union') {
    const arms = (spec: Spec): readonly Spec[] =>
      spec.k === 'union' ? spec.arms.flatMap(arms) : [spec];
    const [one, other] = [before, after].map((spec, side) =>
      arms(spec).find((arm) => promised(side === 0 ? was : is, arm, 'typed')),
    );
    if (one === undefined || other === undefined) return false;
    const stays = arms(after).some((arm) => arm.k === one.k);
    if (one.k !== other.k && stays) return false;
    return one.k === 'union' || other.k === 'union'
      ? keeps(was, is, one)
      : means(was, is, one, other);
  }
  if (is === undefined) return false;
  if (before.k === 'nullable' && was === null) return is === null;
  const [inner, outer] = [before, after].map((spec) => (spec.k === 'nullable' ? spec.of : spec));
  if (inner === undefined || outer === undefined) return false;
  if (inner !== before || outer !== after) return means(was, is, inner, outer);
  if (before.k === 'date') return after.k === 'date' ? keeps(was, is, before) : is !== null;
  if (before.k === 'list' && after.k === 'list' && Array.isArray(was) && Array.isArray(is)) {
    return was.every((one, at) => means(one, is[at], before.of, after.of));
  }
  if (!isJsonObject(was) || !isJsonObject(is)) return keeps(was, is, before);
  return Object.entries(was).every(([name, member]) => {
    const of = (spec: Spec): Spec =>
      (spec.k === 'object' ? spec.members[name] : 'of' in spec ? spec.of : undefined) ?? {
        k: 'any',
      };
    return Object.hasOwn(is, name) && means(member, is[name], of(before), of(after));
  });
}
