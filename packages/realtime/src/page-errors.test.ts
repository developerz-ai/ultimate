// `TopicForbiddenError` is raised by an island's `topic()` and by the sync node's hub, and the hub
// asks for it with `instanceof`: `ChannelHub` latches a refused topic on that class alone, and drops a
// re-decided seat on it or on any policy denial. So it is ONE class whichever module it is named through.

import { describe, expect, test } from 'bun:test';
import { topic } from './channel-ref';
import { TopicForbiddenError as fromServer } from './errors';
import { TopicForbiddenError as fromBarrel } from './index';
import { TopicForbiddenError as fromPage } from './page-errors';
import { RealtimeError } from './realtime-error';

const refusalOf = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return expect.unreachable('the topic was accepted');
};

describe('TopicForbiddenError', () => {
  test('is one class through the page module, the server module and the barrel', () => {
    expect(fromServer).toBe(fromPage);
    expect(fromBarrel).toBe(fromPage);
  });

  test("a topic refused in the client half is the class the hub's instanceof asks for", () => {
    const refusal = refusalOf(() => topic('org-feed', 'a.b'));
    expect(refusal).toBeInstanceOf(fromServer);
    expect(refusal).toBeInstanceOf(RealtimeError);
  });

  test('its code, cause and fix are what they were', () => {
    const refusal = new fromPage({ topic: 'org.1.feed', actorId: null, reason: 'no guard' });
    expect(refusal.code).toBe('X_TOPIC_FORBIDDEN');
    expect(refusal.cause).toBe('actor <anonymous> may not subscribe to "org.1.feed": no guard');
    expect(refusal.fix).toBe(
      'x policy list --json   # then widen the policy on the channel() declaration this topic belongs to, or subscribe as an actor it allows',
    );
  });
});
