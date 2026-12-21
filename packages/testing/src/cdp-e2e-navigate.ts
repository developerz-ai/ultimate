// What a tab's `goto` reads off CDP: the `Page.navigate` reply, and the main frame's loader.
// A dropped reply is expected, so it is answered rather than thrown. The reply is worth reading for
// `errorText` (the ONLY place a refused navigation is named) and for `loaderId`, which tells a new
// document (it has one, and fires the load event) from a fragment jump inside the page on screen.

import type { CdpResult } from '@ultimat3/scraping/cdp';

/** A reply that never ARRIVED is neither kind: a render-process swap drops it and loads anyway. */
export interface NavigateReply {
  readonly kind: 'new-document' | 'fragment' | 'dropped';
  readonly failed: string | undefined;
  /** The new document's loader, when the reply named one. */
  readonly loader?: string;
  /** Why a dropped reply never came: thrown if nothing committed either. */
  readonly error?: unknown;
}

export const droppedReply = (error: unknown): NavigateReply => ({
  kind: 'dropped',
  failed: undefined,
  error,
});

export function navigateReply(answer: CdpResult): NavigateReply {
  const failed = answer.result?.['errorText'];
  const loader = answer.result?.['loaderId'];
  const failedText = typeof failed === 'string' && failed !== '' ? failed : undefined;
  return typeof loader === 'string' && loader !== ''
    ? { kind: 'new-document', failed: failedText, loader }
    : { kind: 'fragment', failed: failedText };
}

/** `Page.getFrameTree`'s answer → the loader of the document the main frame holds now. */
export function frameLoaderOf(tree: CdpResult): unknown {
  const root = tree.result?.['frameTree'];
  return (root as { frame?: { loaderId?: unknown } } | undefined)?.frame?.loaderId;
}

/**
 * Whether the navigation COMMITTED, judged after a budget with no load: the frame holds the loader
 * the reply named, or (a reply that named none) a loader other than the one read before the send.
 * A frame read that failed is no loader, and no proof: both sides must be real ids to differ.
 */
export function committedSince(reply: NavigateReply, before: unknown, now: unknown): boolean {
  if (typeof now !== 'string' || now === '') return false;
  if (reply.loader !== undefined) return now === reply.loader;
  return typeof before === 'string' && before !== '' && now !== before;
}
