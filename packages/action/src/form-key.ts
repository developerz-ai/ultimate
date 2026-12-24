// The key of one RENDERED form (`useFormKey`), and what a post carrying it is filed under. It is the
// Idempotency-Key of a client that cannot set a header: a browser with no script. A key alone names
// nobody's answer: whoever holds the form (the actor, or an anonymous browser's own cookie) and what
// they typed are in the record's name, so a page two visitors were handed never joins their posts.

import {
  compareFingerprint,
  isAnonymous,
  isJsonObject,
  keyedFingerprint,
  logger,
  randomHex,
} from '@ultimat3/core';
import type { UltimateRequest } from '@ultimat3/http';
import { hasRequest, setCookie, useRequestContext, useRequestCookie } from '@ultimat3/http';

/** The hidden field's name. Taken out of every body before the action's schema reads it. */
export const FORM_KEY_FIELD = 'x_form_key';

/** What tells one anonymous browser from another: a session cookie, random, naming nobody. */
export const FORM_COOKIE = '__Host-x_form';

const RECORD_PURPOSE = 'action.form-key';
const MINT_PURPOSE = 'action.form-key.mint';

/** 128 random bits, `randomHex(16)`. */
const RANDOM = /^[0-9a-f]{32}$/;
/** The same, a dot, and the app's own mark on it (`keyedFingerprint`). */
const KEY_SHAPE = /^[0-9a-f]{32}\.[0-9a-z:]{1,64}$/;

/** A key this app made. The mark is what keeps the mechanism opt-in: nobody invents one. */
export const mintFormKey = (): string => {
  const random = randomHex(16);
  return `${random}.${keyedFingerprint(random, MINT_PURPOSE)}`;
};

const shaped = (value: unknown): value is string =>
  typeof value === 'string' && KEY_SHAPE.test(value);

/** One made under a secret that has rotated since does not verify either: its form is unprotected. */
const minted = (value: unknown): value is string =>
  shaped(value) &&
  compareFingerprint(value.slice(33), value.slice(0, 32), MINT_PURPOSE) === 'match';

const isBrowser = (value: unknown): value is string =>
  typeof value === 'string' && RANDOM.test(value);

/**
 * A key for the forms of the page being rendered: `<input type="hidden" name={FORM_KEY_FIELD}
 * value={formKey}>`. A double click on such a form is one post: the copy waits for the first and lands
 * where it did. Anything edited, refused, failed or sent again later is sent as if there were no key. Call it in `load`: for an anonymous visitor it sets a
 * cookie, which makes the page private to that browser. `null` where no single visitor is being
 * answered: outside a request, and on a `static` or `isr` page (warned, for the form is unprotected).
 */
export function useFormKey(): string | null {
  if (!hasRequest()) return null;
  const ctx = useRequestContext('the form key');
  if (ctx.sharedDocument === true) {
    logger.warn('action.form-key.shared-document', {
      path: ctx.url.pathname,
      fix: "defineRoute({ render: 'ssr' })   # a static or isr page is one document for every visitor, so its forms carry no key",
    });
    return null;
  }
  if (isAnonymous(ctx.actor)) {
    // Set on every render, held or new: the `Set-Cookie` is what keeps the page out of shared caches.
    const held = useRequestCookie(FORM_COOKIE);
    setCookie(FORM_COOKIE, isBrowser(held) ? held : randomHex(16), { sameSite: 'Lax' });
  }
  return mintFormKey();
}

/** `fields` without the key: the schema never declared it. A field an app named so is left alone. */
export function withoutFormKey(fields: unknown): unknown {
  if (!isJsonObject(fields) || !Object.hasOwn(fields, FORM_KEY_FIELD)) return fields;
  // Blank is a page that had no key to give (`null`), and a form nested in another posts two.
  const sent = [fields[FORM_KEY_FIELD]].flat();
  if (!sent.every((value) => value === '' || shaped(value))) return fields;
  // A null prototype, as the body was read with: the names are the caller's.
  const rest: Record<string, unknown> = Object.assign(Object.create(null), fields);
  delete rest[FORM_KEY_FIELD];
  return rest;
}

/**
 * Who holds the form: the actor, or the anonymous browser. `undefined` is nobody this post can be
 * told apart by. Without the org, which the first post may change: `form-gate.ts` compares it.
 */
function holderOf(req: UltimateRequest): readonly string[] | undefined {
  const { actor } = req.ctx;
  if (!isAnonymous(actor)) return [actor.kind, actor.id];
  const browser = req.cookie(FORM_COOKIE);
  return isBrowser(browser) ? ['browser', browser] : undefined;
}

/** A field as it is compared: text as sent, a file by its name, type and bytes. */
async function contentOf(value: unknown): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map(contentOf));
  if (!(value instanceof Blob)) return value;
  const digest = new Bun.CryptoHasher('sha256').update(await value.arrayBuffer()).digest('hex');
  return { name: value instanceof File ? value.name : '', type: value.type, digest };
}

/**
 * What this content's posts are filed under, in turn, or `undefined` for one that carries no key of
 * ours or whose holder is unknown: it runs unprotected. Content is part of the name, so an edited form is another post.
 * Keyed, never a bare hash: the fields may hold a short secret, and the record outlives them.
 */
export async function formRecordKey(
  req: UltimateRequest,
  action: string,
): Promise<((turn: number) => string) | undefined> {
  const body = await req.bodyRaw();
  const key = isJsonObject(body) ? body[FORM_KEY_FIELD] : undefined;
  if (!isJsonObject(body) || !minted(key)) return undefined;
  const holder = holderOf(req);
  if (holder === undefined) return undefined;
  const fields: unknown[] = [];
  for (const [name, value] of Object.entries(body)) {
    if (name !== FORM_KEY_FIELD) fields.push([name, await contentOf(value)]);
  }
  const at = `${req.url.pathname}${req.url.search}`;
  const print = keyedFingerprint([at, key, holder, fields], RECORD_PURPOSE);
  // Four members where `idempotencyKeyFor` writes five: the two never name one record.
  return (turn) => JSON.stringify(['form', action, print, turn]);
}
