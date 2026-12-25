// `@ultimat3/realtime/boot` — the page's boot, ONE classic script per document (plan 101), served
// by the CLI like the sync worker. It opens the outbox with the page, so a reload replays what the
// last load queued even if islands only read. An app with no island that reads the outbox is served
// `boot-reader.ts` instead, which carries none of it.

import type { ClientScope } from '@ultimat3/core/page';
import { CLIENT_OUTBOX_MAX_META } from '@ultimat3/core/page';
import { startBoot } from './page-boot';
import { pageOutbox } from './page-outbox';
import { peekPageRealtime } from './page-store';

/**
 * The outbox opens with the page, not with the first write or live hook: a reload that holds
 * neither must still replay what the previous load queued (on open, `online`, the SW's drain).
 * A queued write flushes the persisted rows first, so both are on disk before a reload can come:
 * the page's own boot keeps them, whichever script that was.
 * The ceiling is read when this is called: as the boot starts, before anything is awaited.
 */
function outboxOpener(): () => void {
  const maxQueued = outboxCeiling();
  return () => {
    pageOutbox({ beforeEnqueue: async () => peekPageRealtime()?.flushRecords?.(), maxQueued });
  };
}

/**
 * `realtime.maxQueued` as the server rendered it (`<meta name="ultimate-outbox-max">`), already
 * screened by `defineConfig`; `localOutbox` screens it again where it builds, so a malformed meta
 * is `X_INVARIANT`, never a ceiling no count reaches. Absent: no ceiling.
 */
function outboxCeiling(): number | undefined {
  const doc: { querySelector?: (selector: string) => { content?: unknown } | null } | undefined =
    Reflect.get(globalThis, 'document');
  const content = doc?.querySelector?.(`meta[name="${CLIENT_OUTBOX_MAX_META}"]`)?.content;
  return typeof content === 'string' ? Number(content) : undefined;
}

// Declared here, not imported: a type of another module would change `bootPage`'s public declaration.
type Principal = ClientScope['principal'];

export function bootPage(scope?: { readonly principal: Principal }): Promise<void> {
  return startBoot(outboxOpener(), scope);
}

/**
 * What the page script runs. On a page the reader's boot opened, that boot is done and only the
 * outbox is missing, so it is opened now; on any other it already is, and there is one per page.
 */
export function runBoot(): Promise<void> {
  const open = outboxOpener();
  return startBoot(open).then(open);
}

// As a page script it runs itself; imported by a test (no DOM) it waits to be called.
if (typeof document !== 'undefined') void runBoot();
