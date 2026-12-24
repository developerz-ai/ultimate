// `unsubscribePush`, the settings slice's `pushUnsubscribe()` action — one primitive per file, the layout `x g` writes.
//
// `t` comes from @ultimat3/action, not @ultimat3/schema: an action file imports one package.

import { memberOf } from '@postly/core';
import { pushUnsubscribe } from '@ultimat3/pwa';

/** Forget this browser — the caller's own subscription only. */
export const unsubscribePush = pushUnsubscribe({
  permission: 'member:self',
  check: ({ actor }) => memberOf(actor) !== null,
});
