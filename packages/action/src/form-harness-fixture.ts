// TEST-ONLY. What the form-key cases drive: one action behind a native form, real requests through the
// real pipeline, and a store that is watched. The memory store and Postgres run the same cases.

import { afterAll, afterEach, beforeAll, beforeEach } from 'bun:test';
import { InternalError, UltimateError, userActor } from '@ultimat3/core';
import { ACTION_ANSWER_PARAM } from '@ultimat3/core/page';
import { defineHttpConfig, httpServer, setRedirect } from '@ultimat3/http';
import {
  allow,
  can,
  definePermissions,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
} from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { ActionRateLimit, AnyAction } from './action';
import { action } from './action';
import { ACTION_ANSWER_COOKIE, parseActionAnswer } from './action-answer';
import { FORM_COOKIE, FORM_KEY_FIELD, mintFormKey } from './form-key';
import { toRoute } from './http';
import type { IdempotencyStore } from './idempotency';
import { installIdempotencyStore, resetIdempotency } from './idempotency';

/** A store the cases run on, and its clock. */
export interface FormStore {
  readonly store: IdempotencyStore;
  /** Make every record `ms` older, as the store's own clock sees it. */
  age(ms: number): Promise<void>;
}

const FIX = 'bun test ./packages/action/src/form-gate.test.ts';

/** The handler's own refusal: a 4xx a form is sent back with. */
export class Refused extends UltimateError {
  constructor() {
    super({ code: 'X_NOT_FOUND', cause: 'a fixture', fix: FIX });
  }
}

/** The database, or whatever else a handler and a store stand on, went away. */
export class Broken extends InternalError {
  constructor() {
    super({ cause: 'a fixture', fix: FIX });
  }
}

export const noop = (): void => undefined;

/** What the action under test did, and the switches a test turns to change what it does next. */
export class World {
  /** The title of every run that got as far as its write, and the org each wrote in. */
  readonly written: string[] = [];
  readonly orgs: (string | undefined)[] = [];
  /** Every run that started. */
  started = 0;
  before: () => Promise<void> = () => Promise.resolve();
  after: () => void = noop;
  /** Set: the handler refuses by RETURNING, sending the person here, and writes nothing. */
  refuses: string | undefined;
  /** What the next request's session holds: the first write may change it for the second post. */
  open = true;
  grants: readonly string[] = ['form:post'];
  org = 'org-a';
  /** Set: how the session is read from here on. */
  session: (() => Promise<never>) | undefined;
  /** What happens as somebody looks at a record, and as a reservation comes back. */
  look: () => Promise<void> = () => Promise.resolve();
  reserved: () => Promise<void> = () => Promise.resolve();
  /** Whether the store takes the record of an accepted post. */
  settles = true;
}

export const gate = () => {
  let release = noop;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
};

/** What another request has got to, bounded by the test's own timeout: it runs on real time. */
export const until = async (seen: () => boolean): Promise<void> => {
  while (!seen()) await Bun.sleep(5);
};

export interface Post {
  readonly key?: string;
  readonly title?: string;
  /** Signed in as; absent is anonymous. */
  readonly user?: string;
  /** The anonymous browser's cookie. */
  readonly browser?: string;
  /** No `Referer`: a refusal then has no page to land on, and takes the error path. */
  readonly lost?: boolean;
  readonly signal?: AbortSignal;
}

export const newPost = (more: Post = {}): Post => ({ key: mintFormKey(), user: 'u1', ...more });

export const landedOn = (response: Response): string | null => response.headers.get('location');

export const flashOf = (response: Response) => {
  const url = new URL(landedOn(response) ?? '/', 'http://dev.test');
  const cookie = `${ACTION_ANSWER_COOKIE}_${url.searchParams.get(ACTION_ANSWER_PARAM)}=`;
  const line = response.headers.getSetCookie().find((one) => one.startsWith(cookie));
  if (line === undefined) return null;
  return parseActionAnswer(decodeURIComponent(line.slice(cookie.length).split(';')[0] ?? ''));
};

export class FormHarness {
  under!: FormStore;
  world!: World;
  /** Every key reserved, in order: how a test names the record a post is filed under. */
  reserved!: string[];
  /** Times anybody looked at a record, and records that ended. */
  looks!: number;
  ended!: number;

  watch(under: FormStore): void {
    this.under = under;
    this.world = new World();
    this.reserved = [];
    this.looks = 0;
    this.ended = 0;
    const { store } = under;
    installIdempotencyStore({
      keepsRedaction: true,
      scope: store.scope,
      reserve: async (key, hash, leaseMs) => {
        this.reserved.push(key);
        const reservation = await store.reserve(key, hash, leaseMs);
        await this.world.reserved();
        return reservation;
      },
      settle: async (key, value, id, redacted) => {
        if (!this.world.settles) throw new Broken();
        await store.settle(key, value, id, redacted);
        this.ended += 1;
      },
      fail: async (key, failure, id) => {
        await store.fail?.(key, failure, id);
        this.ended += 1;
      },
      endLost: async (key, failure, id) => (await store.endLost?.(key, failure, id)) ?? false,
      release: async (key, id) => {
        await store.release(key, id);
        this.ended += 1;
      },
      get: async (key) => {
        this.looks += 1;
        await this.world.look();
        return store.get(key);
      },
    });
  }

  /** The action a form posts to; each run that writes answers its own id. */
  target(guarded: boolean, rateLimit?: ActionRateLimit): AnyAction {
    const { world } = this;
    return action({
      input: t.object({ title: t.string.min(2) }),
      output: t.object({ id: t.string }),
      policy: guarded ? can('form:post', () => world.open) : allow(),
      native: { success: (post: { readonly id: string }) => `/done/${post.id}` },
      ...(rateLimit === undefined ? {} : { rateLimit }),
      handle: async ({ input, ctx }) => {
        world.started += 1;
        await world.before();
        if (world.refuses !== undefined) {
          setRedirect(world.refuses);
          return { id: 'none' };
        }
        world.written.push(input.title);
        world.orgs.push(ctx.actor.orgId);
        const id = `${input.title}-${world.written.length}`;
        world.after();
        return { id };
      },
    }).named('sendForm');
  }

  post(on: AnyAction, sent: Post, requestTimeoutMs = 10_000): Promise<Response> {
    const { world } = this;
    const route = toRoute(on);
    const fields = new URLSearchParams({ title: sent.title ?? 'hello' });
    if (sent.key !== undefined) fields.set(FORM_KEY_FIELD, sent.key);
    const headers = new Headers({
      accept: 'text/html,application/xhtml+xml',
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'http://dev.test',
    });
    if (sent.lost !== true) headers.set('referer', 'http://dev.test/form');
    if (sent.browser !== undefined) headers.set('cookie', `${FORM_COOKIE}=${sent.browser}`);
    return httpServer({
      routes: [route],
      config: defineHttpConfig({ rateLimit: { scope: 'process' }, requestTimeoutMs }),
      hooks: {
        authenticate: () => {
          if (world.session !== undefined) return world.session();
          if (sent.user === undefined) return null;
          const actor = userActor({ id: sent.user, orgId: world.org });
          return { ...actor, permissions: world.grants };
        },
      },
    }).fetch(
      new Request(`http://dev.test${route.path}`, {
        method: 'POST',
        headers,
        body: fields.toString(),
        ...(sent.signal === undefined ? {} : { signal: sent.signal }),
      }),
    );
  }
}

/** One harness per `describe`, a fresh store and world before each of its tests. */
export function formHarness(build: () => Promise<FormStore>): FormHarness {
  const harness = new FormHarness();
  let ambient: readonly [readonly string[], Readonly<Record<string, readonly string[]>>];
  beforeAll(() => {
    ambient = [knownPermissions(), permissionDeclarationSites()];
    definePermissions(['form:post']);
  });
  afterAll(() => restorePermissions(...ambient));
  beforeEach(async () => harness.watch(await build()));
  afterEach(() => resetIdempotency());
  return harness;
}
