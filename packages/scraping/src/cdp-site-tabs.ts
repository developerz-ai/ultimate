// The tabs a SITE opens, seen from the browser's own session, and their dialogs answered there. The
// library makes a page of such a tab only once its document is there, and an alert raised while it
// loads has stopped the tab by then: on Chrome 159 the tab never arrived and the opener, which
// shares its renderer, hung with it. So it is asked for its dialogs before its document is let go.

import type { CdpBrowserSessionLike } from './cdp-port';
import type { TabBook } from './cdp-tab-book';
import type { DialogAnswer } from './dialogs';

/** Decides one dialog and lists it. Nobody else can answer one of these tabs: always an answer. */
export type AnswerDialog = (type: string, message: string, url: string) => DialogAnswer;

export interface TabWatch {
  readonly answer: AnswerDialog;
  /** The site opened a tab from another, or one of those closed: `cdp-tab-book.ts`. */
  readonly tabs: Pick<TabBook, 'opened' | 'closed'>;
}

export interface SiteTabs {
  /** Settles once the tab `frameId` belongs to answers its dialogs; nothing for any other frame. */
  ready(frameId: unknown): Promise<void> | undefined;
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** A protocol message as a tab's own session sends it, inside the envelope. */
const inner = (message: unknown): Record<string, unknown> => {
  try {
    return record(JSON.parse(text(message)));
  } catch {
    return {};
  }
};

/**
 * Best effort by design: a browser that refuses any of this (a provider that locks `Target.*`)
 * loses the answers of those tabs and nothing else, so every send is caught.
 */
export async function watchSiteTabs(
  session: CdpBrowserSessionLike,
  watch: TabWatch,
): Promise<SiteTabs> {
  const arming = new Map<string, Promise<void>>();
  /** The sessions opened here. The browser reports every session's messages to this one listener. */
  const ours = new Set<string>();
  let discovered = false;
  const tell = (sessionId: string, id: number, method: string, params = {}): Promise<unknown> =>
    session.send('Target.sendMessageToTarget', {
      sessionId,
      message: JSON.stringify({ id, method, params }),
    });
  const arm = async (targetId: string): Promise<void> => {
    const { sessionId } = record(
      await session.send('Target.attachToTarget', { targetId, flatten: false }),
    );
    if (typeof sessionId !== 'string') return;
    ours.add(sessionId);
    // The answer to the ENVELOPE is enough, and the tab's own reply must not be waited for. On
    // Chrome 159 that reply came 6 to 480 ms later, and all 492 alerts were heard without it, the
    // document answered from inside the browser and the machine loaded included. Waited for, it
    // never came for one of the first ten tabs in each of 5 runs, and that tab never loaded.
    await tell(sessionId, 1, 'Page.enable');
  };
  session.on('Target.targetCreated', (payload) => {
    const { targetId, type, openerId } = record(record(payload)['targetInfo']);
    // Those already open are told first, and a tab the RUN made has no opener.
    if (!discovered || type !== 'page' || typeof targetId !== 'string') return;
    if (typeof openerId !== 'string' || openerId === '') return;
    watch.tabs.opened(targetId, openerId);
    arming.set(
      targetId,
      arm(targetId).catch(() => undefined),
    );
  });
  session.on('Target.targetDestroyed', (payload) => {
    const targetId = text(record(payload)['targetId']);
    if (arming.delete(targetId)) watch.tabs.closed(targetId);
  });
  session.on('Target.detachedFromTarget', (payload) => {
    ours.delete(text(record(payload)['sessionId']));
  });
  session.on('Target.receivedMessageFromTarget', (payload) => {
    const { sessionId, message } = record(payload);
    if (typeof sessionId !== 'string' || !ours.has(sessionId)) return;
    const { method, params } = inner(message);
    if (method !== 'Page.javascriptDialogOpening') return;
    const dialog = record(params);
    const said = watch.answer(text(dialog['type']), text(dialog['message']), text(dialog['url']));
    tell(sessionId, 2, 'Page.handleJavaScriptDialog', {
      accept: said.answer === 'accept',
      ...(said.promptText === undefined ? {} : { promptText: said.promptText }),
    }).catch(() => undefined);
  });
  await session.send('Target.setDiscoverTargets', { discover: true }).catch(() => undefined);
  discovered = true;
  return { ready: (frameId) => (typeof frameId === 'string' ? arming.get(frameId) : undefined) };
}
