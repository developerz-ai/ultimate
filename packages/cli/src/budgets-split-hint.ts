// The third way out of a JS budget, named only where it applies: a page that loads two or more
// islands built apart (`islands.sharedChunks` off, and no group joined them) carries each one's own
// copy of what they share — Solid, `@ultimat3/ui` — and one split build fetches that once. Measured
// on one app (2026-11-30): a frame page with four such islands went 143.8 kB → 115.1 kB.

import type { ChargedFile } from './budgets-charged';

/** An island ENTRY at its served URL: not a split build's shared chunk, not the Solid vendor. */
const ISLAND_ENTRY = /^\/islands\/(?!chunk-|vendor-)([a-z0-9-]+?)-[0-9a-f]{8}\.js$/;

/** The entries `charged` holds, by module id (`palette`, `theme-toggle`). */
export const islandEntriesOf = (charged: readonly ChargedFile[] | undefined): readonly string[] =>
  (charged ?? []).flatMap((file) => {
    const id = ISLAND_ENTRY.exec(file.url)?.[1];
    return id === undefined ? [] : [id];
  });

/**
 * `; or islands: { sharedChunks: true } …` when the page loads two or more island entries and the
 * app builds by route (the default), else nothing: with one island, or one split build already,
 * there is no second copy to remove.
 */
export function splitBuildHint(
  charged: readonly ChargedFile[] | undefined,
  sharedChunks: boolean,
): string {
  if (sharedChunks) return '';
  const entries = islandEntriesOf(charged);
  if (entries.length < 2) return '';
  return `; or islands: { sharedChunks: true } in app.config.ts — this page loads ${String(entries.length)} islands (${entries.join(', ')}), and each one built apart carries its own copy of what they share; one split build fetches it once (then weigh every route: a page whose islands share little can pay more)`;
}
