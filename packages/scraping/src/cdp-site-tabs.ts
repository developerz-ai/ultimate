// The tabs a SITE opens, seen from the browser's own session, and their dialogs answered there. The
// library makes a page of such a tab only once its document is there, and an alert raised while it
// loads has stopped the tab by then: on Chrome 159 the tab never arrived and the opener, which
// shares its renderer, hung with it. So it is asked for its dialogs before its document is let go.

import type { CdpBrowserSessionLike } from './cdp-port';
import type { DialogAnswer } from './dialogs';

/** Decides one dialog and lists it. `undefined` leaves it to whoever else is listening. */
export type AnswerDialog = (type: string, message: string) => DialogAnswer;

export interface TabWatch {
  readonly answer: AnswerDialog;
  /** The set of tabs changed, so which one is in front did as well. */
  readonly moved: () => void;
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
    await tell(sessionId, 1, 'Page.enable');
  };
  session.on('Target.targetCreated', (payload) => {
    const { targetId, type, openerId } = record(record(payload)['targetInfo']);
    // Those already open are told first, and a tab the RUN made has no opener.
    if (!discovered || type !== 'page' || typeof targetId !== 'string' || !openerId) return;
    watch.moved();
    arming.set(
      targetId,
      arm(targetId).catch(() => undefined),
    );
  });
  session.on('Target.targetDestroyed', (payload) => {
    if (arming.delete(text(record(payload)['targetId']))) watch.moved();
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
    const said = watch.answer(text(dialog['type']), text(dialog['message']));
    tell(sessionId, 2, 'Page.handleJavaScriptDialog', {
      accept: said.answer === 'accept',
      ...(said.promptText === undefined ? {} : { promptText: said.promptText }),
    }).catch(() => undefined);
  });
  await session.send('Target.setDiscoverTargets', { discover: true }).catch(() => undefined);
  discovered = true;
  return { ready: (frameId) => (typeof frameId === 'string' ? arming.get(frameId) : undefined) };
}
