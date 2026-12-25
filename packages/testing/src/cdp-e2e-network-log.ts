// One responsibility: the browser's log of requests and WebSockets, each ONE line, although Chrome
// reports a target's traffic on every session attached to it. A service worker has one session from
// the browser and one from each open page of its origin: with three tabs, four reports per request.
//
// The line is the FIRST report, from whichever session makes it; the target's other sessions each
// owe a copy, which is dropped when it comes. Not one session chosen to speak for the target:
// measured in Chrome 159, which of them reports a request first changes from one request to the
// next, so a request only the others had reported when the chosen one detached would be lost.

import { stringField } from '@ultimat3/core';
import type { CdpConnection } from '@ultimat3/scraping/cdp';
import { isNetworkProbe } from './cdp-network-probe';

export interface NetworkLog {
  /** Every WebSocket url, in the order they were opened. */
  sockets(): readonly string[];
  /** Every request, `METHOD url`, in the order they were sent. */
  requests(): readonly string[];
}

interface Watcher {
  readonly targetId: string;
  /** Reports another session of the target made first, each → how many copies are still to come. */
  readonly owed: Map<string, number>;
}

/** Listens from the call on: made before the first target attaches, it knows every session. */
export function networkLog(connection: CdpConnection): NetworkLog {
  const watchers = new Map<string, Watcher>(); // sessionId → what it watches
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
    for (const other of watchers.values()) {
      if (other === own || other.targetId !== own.targetId) continue;
      other.owed.set(report, (other.owed.get(report) ?? 0) + 1);
    }
    return true;
  };

  connection.on('Target.attachedToTarget', (params) => {
    const session = stringField(params, 'sessionId');
    const targetId = stringField(params['targetInfo'], 'targetId');
    if (session === undefined || targetId === undefined) return;
    watchers.set(session, { targetId, owed: new Map() });
  });
  // What it still owed goes with it. What it reported stays owed by the others.
  connection.on('Target.detachedFromTarget', (params) => {
    const session = stringField(params, 'sessionId');
    if (session !== undefined) watchers.delete(session);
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
    // The line beside the id: a redirect keeps its id over every hop, and each hop is a request.
    if (isNew(session, `${stringField(params, 'requestId') ?? ''} ${line}`)) requests.push(line);
  });

  return { sockets: () => [...sockets], requests: () => [...requests] };
}
