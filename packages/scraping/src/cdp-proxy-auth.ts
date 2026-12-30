// The exit's user and password, to the exit alone. The library's `page.authenticate()` answers any
// challenge with them: on Chrome 159 a scraped site that said `401 Basic` was sent the proxy's
// password, by the first page and by every tab the site opened. The browser says who is asking.

import type { CdpBrowserSessionLike } from './cdp-port';

export interface ProxyCredentials {
  readonly username: string;
  readonly password: string;
}

/** Requests remembered as answered once. Chrome keeps what a proxy took, so few are ever asked. */
const MAX_ANSWERED = 1_000;

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/**
 * Heard only while `Fetch.enable` was sent `handleAuthRequests: true` on the same session, which
 * sees every tab. A site's own challenge gets the browser's default, which is to show its 401.
 */
export function answerProxyChallenges(
  session: CdpBrowserSessionLike,
  credentials: ProxyCredentials,
): void {
  const answered = new Set<string>();
  const responseTo = (requestId: string, source: unknown): Record<string, unknown> => {
    if (source !== 'Proxy') return { response: 'Default' };
    // Asked again is refused: the same password a second time is the same answer, for ever.
    if (answered.has(requestId)) return { response: 'CancelAuth' };
    if (answered.size >= MAX_ANSWERED) answered.clear();
    answered.add(requestId);
    return { response: 'ProvideCredentials', ...credentials };
  };
  session.on('Fetch.authRequired', (payload) => {
    const { requestId, authChallenge } = record(payload);
    if (typeof requestId !== 'string') return;
    const authChallengeResponse = responseTo(requestId, record(authChallenge)['source']);
    // Caught, never floated: the tab may be gone by the time this answers.
    session
      .send('Fetch.continueWithAuth', { requestId, authChallengeResponse })
      .catch(() => undefined);
  });
}
