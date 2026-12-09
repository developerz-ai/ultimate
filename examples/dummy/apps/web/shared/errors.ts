/**
 * The error both surfaces raise about WHO is calling — one, and it belongs to no feature.
 *
 * `NotAMember` sat here beside it until 2026-08-24 and has moved DOWN to `@postly/core`, next to
 * the `memberOf` whose `null` it refuses: `packages/mcp` needs the same refusal and a package
 * cannot import `apps/web/shared/`. This one stays, because `ActorFacts` is an `app/` concern and
 * nothing under `packages/` resolves them.
 */

// No default docs link for any code below: an app's code has no page on the framework's docs
// site, so `UltimateError` leaves `docs` absent (32.0.0; `errorDocsUrl(code)` is for framework
// codes alone). A declaration that has a page to point at sets `docs:` itself.

import { defineError } from '@ultimat3/core/page';

/**
 * Raised by `useActor()` when nothing resolved the app's actor facts for this request.
 *
 * A named failure rather than `undefined.name` in a heading, because the states are not
 * distinguishable downstream: an actor minted by a job, a test or an MCP token exchange carries no
 * member row either, and each is a legitimate actor the `app/` surface simply cannot render for.
 * `ActorFacts` is optional per key on purpose (`packages/core/src/actor.ts`) — an unresolved fact
 * is `undefined`, so this is where "nobody resolved it" becomes an instruction. 403: the caller is
 * somebody, and not somebody `app/` renders for.
 */
export const ActorUnresolved = defineError({
  code: 'X_ACTOR_UNRESOLVED',
  title: 'the request actor carries no member to render',
  status: 403,
  cause:
    'the request actor carries no `member`/`org` fact, so app/ has no member row to render — ' +
    'an anonymous, job or agent actor reads exactly the same way',
  fix: 'mint the request actor with postlyActor({ member, org }) from apps/web/shared/actor.ts',
});
