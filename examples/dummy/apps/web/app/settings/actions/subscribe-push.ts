// `subscribePush`, the settings slice's `pushSubscribe()` action — one primitive per file, the layout `x g` writes.
//
// `t` comes from @ultimat3/action, not @ultimat3/schema: an action file imports one package.

import { memberOf } from '@postly/core';
import { pushSubscribe } from '@ultimat3/pwa';

/**
 * Web Push for this browser. Factories over `action` — each one is a real action with its route,
 * typed client and contract tests — storing the subscription against the member the request ran as
 * (never an id the body names). `member:self` because subscribing is a preference of your own; the
 * framework refuses an agent whatever the permission says.
 */
export const subscribePush = pushSubscribe({
  permission: 'member:self',
  check: ({ actor }) => memberOf(actor) !== null,
});
