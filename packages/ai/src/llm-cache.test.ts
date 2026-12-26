// The semantic cache half of `llm()`: what a partition is, and — the guarantee that matters —
// that a declaration which names none does NOT put every tenant in one store. `lookup` is a cosine
// nearest neighbour with no tenant predicate, so partitioning is the only thing that makes a
// cross-tenant answer structurally impossible.

import { beforeEach, describe, expect, test } from 'bun:test';
import { anonymousCtx } from '@ultimat3/action';
import { memorySemanticCache } from '@ultimat3/cache';
import type { ActorFactMap } from '@ultimat3/core';
import { ctxOf, userActor } from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { providerGateway } from './gateway';
import { llm } from './llm';
import {
  ANSWER,
  ctxFor,
  declare,
  install,
  OTHER_ID,
  POST_ID,
  promptFor,
  stub,
} from './llm-fixture';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';
import { definePrompt } from './prompt';
import {
  installAiEmbedder,
  installAiGateway,
  installSemanticCache,
  resetAiRuntime,
} from './runtime';

// The framework registers no model: this suite registers the rows it names (`model-fixture.ts`).
useFixtureModels();

beforeEach(() => {
  resetAiRuntime();
});

describe('the semantic cache', () => {
  test('a repeated prompt is answered without a second model call', async () => {
    const { provider, seen } = stub(ANSWER);
    install(provider);
    const summarize = declare(promptFor(), {
      cache: { semantic: { threshold: 0.99, ttl: '7d' } },
    });

    await summarize({ postId: POST_ID }, { ctx: anonymousCtx() });
    await summarize({ postId: POST_ID }, { ctx: anonymousCtx() });
    expect(seen.length).toBe(1);
  });

  test('scopes are separate stores, so one tenant never reads another tenant answer', async () => {
    const { provider, seen } = stub(ANSWER, ANSWER);
    install(provider);
    let tenant = 'org-a';
    const summarize = declare(promptFor(), {
      // Same rendered prompt, different scope: a shared store would hit on cosine alone.
      cache: { semantic: { threshold: 0.5, scope: () => tenant } },
    });

    await summarize({ postId: POST_ID }, { ctx: anonymousCtx() });
    tenant = 'org-b';
    await summarize({ postId: POST_ID }, { ctx: anonymousCtx() });
    expect(seen.length).toBe(2);
  });

  test('a prompt version bump invalidates it — that is what the bump is for', async () => {
    const { provider, seen } = stub(ANSWER, ANSWER);
    install(provider);
    const cache = { semantic: { threshold: 0.99 } } as const;
    const v1 = declare(promptFor('bumped', '1.0.0'), { cache });
    await v1({ postId: POST_ID }, { ctx: anonymousCtx() });
    await v1({ postId: POST_ID }, { ctx: anonymousCtx() });
    expect(seen.length).toBe(1);

    const v2 = declare(promptFor('bumped', '2.0.0'), { cache });
    await v2({ postId: POST_ID }, { ctx: anonymousCtx() });
    expect(seen.length).toBe(2);
  });

  // S2. The default was `'global'`: one store for the whole process, and `lookup` is a cosine
  // nearest neighbour with no tenant predicate. `runtime.ts` states the rule correctly — "cosine
  // similarity has no notion of a tenant, so two tenants asking near-identical questions of a
  // shared cache is one tenant reading the other's answer" — and the default contradicted it.
  test('two tenants asking the SAME prompt do not share an answer by default', async () => {
    const { provider, seen } = stub(ANSWER, ANSWER);
    install(provider);
    // No `scope` at all — the shape `wiki/Money.md` and `wiki/MCP-And-AI.md` both print.
    const summarize = declare(promptFor(), { cache: { semantic: { threshold: 0.5 } } });

    await summarize({ postId: POST_ID }, { ctx: ctxFor('ada', 'org-a') });
    await summarize({ postId: POST_ID }, { ctx: ctxFor('grace', 'org-b') });
    expect(seen.length).toBe(2);
  });

  test('the same actor still hits — the default narrows, it does not disable', async () => {
    const { provider, seen } = stub(ANSWER);
    install(provider);
    const summarize = declare(promptFor(), { cache: { semantic: { threshold: 0.5 } } });

    await summarize({ postId: POST_ID }, { ctx: ctxFor('ada', 'org-a') });
    await summarize({ postId: POST_ID }, { ctx: ctxFor('ada', 'org-a') });
    expect(seen.length).toBe(1);
  });

  test('two actors of ONE org do not share either — narrowest, not tenant-wide', async () => {
    // `readAuthority`'s rule: a read that says nothing gets the narrowest key. Widening to a
    // tenant is a statement about what the rows are, and it has to be written down.
    const { provider, seen } = stub(ANSWER, ANSWER);
    install(provider);
    const summarize = declare(promptFor(), { cache: { semantic: { threshold: 0.5 } } });

    await summarize({ postId: POST_ID }, { ctx: ctxFor('ada', 'org-a') });
    await summarize({ postId: POST_ID }, { ctx: ctxFor('linus', 'org-a') });
    expect(seen.length).toBe(2);
  });

  // One id is not one grant set: a role revoked inside the `ttl`, or one identity holding two role
  // sets. `vars()` may read `ctx.actor.roles`, so an id-only key handed a member the admin's answer.
  test('one actor id under two grant sets does not share an answer', async () => {
    const { provider, seen } = stub(ANSWER, ANSWER, ANSWER, ANSWER, ANSWER, ANSWER, ANSWER);
    install(provider);
    const summarize = declare(promptFor(), { cache: { semantic: { threshold: 0.5 } } });
    const as = (init: Partial<Parameters<typeof userActor>[0]>) =>
      ctxOf({ actor: userActor({ id: 'ada', orgId: 'org-a', ...init }) });

    await summarize({ postId: POST_ID }, { ctx: as({ roles: ['admin'] }) });
    await summarize({ postId: POST_ID }, { ctx: as({ roles: ['member'] }) });
    await summarize({ postId: POST_ID }, { ctx: as({ scopes: ['posts:read'] }) });
    await summarize({ postId: POST_ID }, { ctx: as({ permissions: ['post:publish'] }) });
    await summarize(
      { postId: POST_ID },
      { ctx: as({ onBehalfOf: { actorKind: 'user', actorId: 'grace' } }) },
    );
    expect(seen.length).toBe(5);
    // A set: two orderings of one grant are one entry.
    await summarize({ postId: POST_ID }, { ctx: as({ roles: ['a', 'b'] }) });
    await summarize({ postId: POST_ID }, { ctx: as({ roles: ['b', 'a', 'a'] }) });
    expect(seen.length).toBe(6);
  });

  // `vars()` may read a fact as it may read a role, so the facts are in the partition too.
  test('one actor id under two sets of facts does not share an answer; the same facts do', async () => {
    const { provider, seen } = stub(ANSWER, ANSWER, ANSWER, ANSWER, ANSWER);
    install(provider);
    const summarize = declare(promptFor(), { cache: { semantic: { threshold: 0.5 } } });
    const as = (facts: Readonly<Record<string, unknown>>) =>
      ctxOf({ actor: userActor({ id: 'ada', orgId: 'org-a', facts: facts as ActorFactMap }) });

    await summarize({ postId: POST_ID }, { ctx: as({}) });
    await summarize({ postId: POST_ID }, { ctx: as({ plan: 'free', teams: new Set(['a', 'b']) }) });
    await summarize({ postId: POST_ID }, { ctx: as({ plan: 'pro', teams: new Set(['a', 'b']) }) });
    await summarize({ postId: POST_ID }, { ctx: as({ plan: 'pro', teams: new Set(['a']) }) });
    expect(seen.length).toBe(4);
    await summarize({ postId: POST_ID }, { ctx: as({ teams: new Set(['a', 'b']), plan: 'pro' }) });
    expect(seen.length).toBe(4);
    // `vars()` may read the first team, and in another order that is another one.
    await summarize({ postId: POST_ID }, { ctx: as({ teams: new Set(['b', 'a']), plan: 'pro' }) });
    expect(seen.length).toBe(5);
  });

  test('an actor with a fact no key can name has no default partition: every call asks the model', async () => {
    class Viewer {
      readonly plan = 'pro';
    }
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    for (const fact of [() => true, new Viewer(), Promise.resolve(1), cycle]) {
      const { provider, seen } = stub(ANSWER, ANSWER, ANSWER);
      install(provider);
      const ctx = ctxOf({ actor: userActor({ id: 'ada', facts: { fact } as ActorFactMap }) });
      const summarize = declare(promptFor(), { cache: { semantic: { threshold: 0.5 } } });
      await summarize({ postId: POST_ID }, { ctx });
      await summarize({ postId: POST_ID }, { ctx });
      expect(seen.length).toBe(2);
      // A partition the declaration names is the author's, and it is used as written.
      const scoped = declare(promptFor(), {
        cache: { semantic: { threshold: 0.5, scope: () => 'everyone' } },
      });
      await scoped({ postId: POST_ID }, { ctx });
      await scoped({ postId: POST_ID }, { ctx });
      expect(seen.length).toBe(3);
      resetAiRuntime();
    }
  });

  /**
   * The reported symptom, and the reason this is a partition rather than a prompt fix: the model
   * is TOLD the locale (`Write the summary in the locale {{locale}}`), so it answers correctly —
   * and the cache then hands one reader the other's language. `lookup` is a cosine nearest
   * neighbour, and `en` against `es` is one token in a prompt carrying a whole post: measured
   * with this package's own `HashEmbedder`, two renderings of the reference app's summarize
   * template differing ONLY in that token sit at **0.9986**, against a declared threshold of
   * 0.97. No threshold an app can defend separates them — 0.999 would also lose an honest repeat.
   */
  test('two locales are two answers, so a summary never comes back in the wrong language', async () => {
    const { provider, seen } = stub(ANSWER, ANSWER);
    install(provider);
    const summarize = declare(promptFor(), { cache: { semantic: { threshold: 0.5 } } });

    await summarize({ postId: POST_ID }, { ctx: ctxFor('ada', 'org-a', 'es') });
    await summarize({ postId: POST_ID }, { ctx: ctxFor('ada', 'org-a', 'en') });
    expect(seen.length).toBe(2);
  });

  test('one locale still hits — the partition narrows, it does not disable', async () => {
    const { provider, seen } = stub(ANSWER);
    install(provider);
    const summarize = declare(promptFor(), { cache: { semantic: { threshold: 0.5 } } });

    await summarize({ postId: POST_ID }, { ctx: ctxFor('ada', 'org-a', 'es') });
    await summarize({ postId: POST_ID }, { ctx: ctxFor('ada', 'org-a', 'es') });
    expect(seen.length).toBe(1);
  });

  /**
   * A declared `scope` answers "who may share this answer". The locale is not that question — it
   * is part of what the answer IS, like the prompt version — so it partitions a written-down
   * shared store too. An app that writes `scope: () => 'global'` is stating that every caller may
   * read one another's summaries, never that a Spanish one will do for an English reader.
   */
  test('a written-down shared cache is still not shared ACROSS locales', async () => {
    const { provider, seen } = stub(ANSWER, ANSWER);
    install(provider);
    const summarize = declare(promptFor(), {
      cache: { semantic: { threshold: 0.5, scope: () => 'global' } },
    });

    await summarize({ postId: POST_ID }, { ctx: ctxFor('ada', 'org-a', 'es') });
    await summarize({ postId: POST_ID }, { ctx: ctxFor('grace', 'org-b', 'en') });
    expect(seen.length).toBe(2);
  });

  test('a shared cache is possible, and has to be written down', async () => {
    const { provider, seen } = stub(ANSWER);
    install(provider);
    const summarize = declare(promptFor(), {
      cache: { semantic: { threshold: 0.5, scope: () => 'global' } },
    });

    await summarize({ postId: POST_ID }, { ctx: ctxFor('ada', 'org-a') });
    await summarize({ postId: POST_ID }, { ctx: ctxFor('grace', 'org-b') });
    expect(seen.length).toBe(1);
  });

  test('scope is handed the ctx as well as the input, like vars()', async () => {
    // It took `input` alone, so the ONE thing a partition may never be chosen by — a value the
    // caller sends — was the only thing it could be chosen by.
    const { provider } = stub(ANSWER);
    install(provider);
    const seenArgs: { input: { postId: string }; actorId: string }[] = [];
    const summarize = declare(promptFor(), {
      cache: {
        semantic: {
          threshold: 0.99,
          scope: ({ input, ctx }) => {
            seenArgs.push({ input, actorId: ctx.actor.id });
            return ctx.actor.orgId ?? 'none';
          },
        },
      },
    });

    await summarize({ postId: POST_ID }, { ctx: ctxFor('ada', 'org-a') });
    expect(seenArgs).toEqual([{ input: { postId: POST_ID }, actorId: 'ada' }]);
  });

  test('an unrelated input misses, so the cache never answers the wrong question', async () => {
    const { provider, seen } = stub(ANSWER, ANSWER);
    install(provider);
    const summarize = declare(promptFor(), {
      cache: { semantic: { threshold: 0.99 } },
    });

    await summarize({ postId: POST_ID }, { ctx: anonymousCtx() });
    await summarize({ postId: OTHER_ID }, { ctx: anonymousCtx() });
    expect(seen.length).toBe(2);
  });
});

// The entry key was a 32-bit FNV-1a of the rendered prompt, and FNV-1a collides on short words:
// `costarring` and `liquid` hash alike, and so does anything that STARTS with them. Two prompts
// differing only there wrote one entry, the second overwriting the first.
describe('the entry key', () => {
  test('two rendered prompts that collide under FNV-1a are two entries', async () => {
    const keys: string[] = [];
    const inner = memorySemanticCache();
    const { provider } = stub({ answer: 'ok' }, { answer: 'ok' });
    installAiGateway(providerGateway({ defaultModel: FIXTURE_MODEL, providers: [provider] }));
    // Orthogonal per first letter, so the two prompts never answer each other's lookup and the
    // entry KEY is the only thing under test.
    installAiEmbedder({
      name: 'first-letter',
      dimension: 26,
      embed: async (texts) =>
        texts.map((text) => {
          const vector = new Float32Array(26);
          vector[(text.charCodeAt(0) - 97 + 26) % 26] = 1;
          return vector;
        }),
    });
    installSemanticCache(() => ({
      ...inner,
      lookup: (embedding, threshold) => inner.lookup(embedding, threshold),
      remember(key, embedding, value, options) {
        keys.push(key);
        return inner.remember(key, embedding, value, options);
      },
    }));
    const ask = llm({
      input: t.object({ q: t.string }),
      output: t.object({ answer: t.string }),
      prompt: definePrompt<{ q: string }>({
        id: 'fnv-collide',
        version: '1.0.0',
        template: '{{q}}',
      }),
      vars: ({ input }) => ({ q: input.q }),
      cache: { semantic: { threshold: 0.99 } },
      policy: allow(),
    }).named('fnvCollide');
    await ask({ q: 'costarring' }, { ctx: anonymousCtx() });
    await ask({ q: 'liquid' }, { ctx: anonymousCtx() });
    expect(keys.length).toBe(2);
    expect(keys[0]).not.toBe(keys[1]);
  });
});

/**
 * The consumer of the rule the cache states: a similarity that is not a number is not a match.
 * The embedder here carries a NaN component, so every similarity the cache computes against a
 * stored entry is `NaN` — and every comparison against `NaN` is false. The entry therefore
 * skipped the floor, became the best match, and the SECOND prompt was answered with the FIRST
 * one's completion: a different question, answered with somebody else's answer, schema-valid and
 * so accepted by the output check. The schema is not what saves you here — the floor is.
 */
describe('a broken embedding never serves another prompt answer', () => {
  test('two unrelated prompts get two answers, even with a directionless embedding', async () => {
    const { provider, seen } = stub(ANSWER, { summary: 'the other post', tags: ['other'] });
    installAiGateway(providerGateway({ defaultModel: FIXTURE_MODEL, providers: [provider] }));
    installAiEmbedder({
      name: 'nan-component',
      dimension: 3,
      embed: async (texts) =>
        texts.map((text) => {
          const vector = new Float32Array(3);
          vector[0] = 1;
          vector[1] = Number.NaN;
          vector[2] = text.includes(POST_ID) ? 1 : 2;
          return vector;
        }),
    });
    const summarize = declare(promptFor(), { cache: { semantic: { threshold: 0.99 } } });

    await summarize({ postId: POST_ID }, { ctx: anonymousCtx() });
    const second = await summarize({ postId: OTHER_ID }, { ctx: anonymousCtx() });

    // The provider was reached twice: the second prompt did not read the first prompt's entry.
    expect(seen.length).toBe(2);
    expect(second).toEqual({ summary: 'the other post', tags: ['other'] });
  });
});
