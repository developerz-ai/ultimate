// One responsibility: the browser's log of requests and WebSockets, each ONE line, although Chrome
// reports a target's traffic on every session attached to it. A service worker has one session from
// the browser and one from each open page of its origin: with three tabs, four reports per request.
//
// The line is the FIRST report, from whichever session makes it; the target's other sessions each
// owe a copy, which is dropped when it comes. Not one session chosen to speak for the target:
// measured in Chrome 159, which of them reports a request first changes from one request to the
// next, so a request only the others had reported when the chosen one detached would be lost.

import { isJsonObject, stringField } from '@ultimat3/core';
import type { CdpConnection } from '@ultimat3/scraping/cdp';
import { isNetworkProbe } from './cdp-network-probe';

export interface NetworkLog {
  /** Every WebSocket url, in the order first reported: one target's as it opened them. */
  sockets(): readonly string[];
  /** Every request, `METHOD url`, in the order first reported: one target's as it sent them. */
  requests(): readonly string[];
}

/**
 * How many reports a session may owe. A copy comes within moments of the first report, so a session
 * this far behind most likely had its network domain off, and the oldest is let go. That bounds what
 * is held, and proves nothing: a copy that comes after all is logged as a request of its own.
 */
export const OWED_MAX = 10_000;

interface Watcher {
  readonly targetId: string;
  /** Reports another session of the target made first, each → how many copies are still to come. */
  readonly owed: Map<string, number>;
}

/**
 * Which hop of a redirect a report is of, `''` for none. A hop back to the same address has the id
 * and the line of the one before it, and the time its redirect was answered: measured in Chrome 159,
 * that time is one per hop, and the same from every session.
 */
const hopOf = (params: Readonly<Record<string, unknown>>): string => {
  const redirect = params['redirectResponse'];
  if (!isJsonObject(redirect)) return '';
  const at = redirect['responseTime'];
  return `redirected ${typeof at === 'number' ? String(at) : ''} `;
};

/** Listens from the call on: made before the first target attaches, it knows every session. */
export function networkLog(connection: CdpConnection): NetworkLog {
  const watchers = new Map<string, Watcher>(); // by session id
  const byTarget = new Map<string, Set<Watcher>>();
  const sockets: string[] = [];
  const requests: string[] = [];

  /** Whether this is the first word of `report`, rather than another session's copy of it. */
  const isNew = (session: string | undefined, report: string): boolean => {
    const own = session === undefined ? undefined : watchers.get(session);
    if (own === undefined) return true;
    const copies = own.owed.get(report) ?? 0;
    if (copies > 0) {
      if (copies === 1) own.owed.delete(report);
      else own.owed.set(report, copies - 1);
      return false;
    }
    for (const other of byTarget.get(own.targetId) ?? []) {
      if (other === own) continue;
      other.owed.set(report, (other.owed.get(report) ?? 0) + 1);
      const [oldest = report] = other.owed.keys();
      if (other.owed.size > OWED_MAX) other.owed.delete(oldest);
    }
    return true;
  };

  connection.on('Target.attachedToTarget', (params) => {
    const session = stringField(params, 'sessionId');
    const targetId = stringField(params['targetInfo'], 'targetId');
    if (session === undefined || targetId === undefined) return;
    const watcher: Watcher = { targetId, owed: new Map() };
    watchers.set(session, watcher);
    byTarget.set(targetId, (byTarget.get(targetId) ?? new Set()).add(watcher));
  });
  // What it still owed goes with it. What it reported stays owed by the others.
  connection.on('Target.detachedFromTarget', (params) => {
    const session = stringField(params, 'sessionId');
    const watcher = session === undefined ? undefined : watchers.get(session);
    if (session === undefined || watcher === undefined) return;
    watchers.delete(session);
    const left = byTarget.get(watcher.targetId);
    left?.delete(watcher);
    if (left?.size === 0) byTarget.delete(watcher.targetId);
  });
  connection.on('Network.webSocketCreated', (params, session) => {
    const url = stringField(params, 'url') ?? '';
    if (isNew(session, `${stringField(params, 'requestId') ?? ''} ${url}`)) sockets.push(url);
  });
  connection.on('Network.requestWillBeSent', (params, session) => {
    const url = stringField(params['request'], 'url') ?? '';
    // The switch's own proof, not the app's traffic: a test that counts requests never sees it.
    if (isNetworkProbe(url)) return;
    const line = `${stringField(params['request'], 'method') ?? '?'} ${url}`;
    // The hop and the line beside the id: a redirect keeps its id, and each hop is a request.
    const report = `${stringField(params, 'requestId') ?? ''} ${hopOf(params)}${line}`;
    if (isNew(session, report)) requests.push(line);
  });

  return { sockets: () => [...sockets], requests: () => [...requests] };
}
