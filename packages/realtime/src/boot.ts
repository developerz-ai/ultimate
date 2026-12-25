// `@ultimat3/realtime/boot` — the page's boot, ONE classic script per document (plan 101), served
// by the CLI like the sync worker. It opens the outbox with the page, so a reload replays what the
// last load queued even if islands only read. An app with no island that reads the outbox is served
// `boot-reader.ts` instead, which carries none of it.

import type { ClientScope } from '@ultimat3/core/page';
import { CLIENT_OUTBOX_MAX_META } from '@ultimat3/core/page';
import { startBoot } from './page-boot';
import { pageOutbox } from './page-outbox';
import { peekPageRealtime } from './page-store';
import { pageMeta } from './sync-meta';

/**
 * `realtime.maxQueued` as the server rendered it (`<meta name="ultimate-outbox-max">`), already
 * screened by `defineConfig`; `localOutbox` screens it again where it builds, so a malformed meta
 * is `X_INVARIANT`, never a ceiling no count reaches. Absent: no ceiling.
 */
function outboxCeiling(): number | undefined {
  const content = pageMeta(CLIENT_OUTBOX_MAX_META);
  return content === undefined ? undefined : Number(content);
}

// Declared here, not imported: a type of another module would change `bootPage`'s public declaration.
type Principal = ClientScope['principal'];

/**
 * The outbox opens with the page, not with the first write or live hook: a reload that holds
 * neither must still replay what the previous load queued (on open, `online`, the SW's drain).
 * A queued write flushes the persisted rows first, so both are on disk before a reload can come:
 * the page's own boot keeps them, whichever script that was.
 *
 * On a page the reader's boot opened, that boot is done and only the outbox is missing: it opens
 * after it. On any other it is there by then, and there is one per page.
 */
export function bootPage(scope?: { readonly principal: Principal }): Promise<void> {
  const maxQueued = outboxCeiling(); // as the boot starts, before anything is awaited
  const open = (): void => {
    pageOutbox({ beforeEnqueue: async () => peekPageRealtime()?.persister?.flush(), maxQueued });
  };
  const booted = startBoot(open, scope);
  void booted.then(open);
  return booted;
}

// As a page script it runs itself; imported by a test (no DOM) it waits to be called.
if (typeof document !== 'undefined') void bootPage();
