// The PUBLISHING process of `channel-publish.live.test.ts`: what a worker is to a `sync` node — its
// own connection to the bus, no hub and no socket. Run as `bun <this file> <org id>`, the bus the
// suite's own `TEST_NATS_URL`: an address may hold a password, and a command line is anybody's to read. It
// declares the same events-only channel, publishes one event on it and exits.

import { allow } from '@ultimat3/policy';
import { channel } from './channel-decl';
import { installChannelTransport, publishChannelEvent } from './channel-publish';
import { NatsTransport } from './nats-transport';

/** The declaration both processes make — a channel is code, loaded by every role. */
export const declareLiveFeed = () =>
  channel('livefeed', {
    params: ['orgId'],
    catchUp: { name: 'liveFeedRead' },
    events: true,
    policy: allow('public'),
  });

/** The bucket the bus's presence KV lives in for this suite; never the default a real app uses. */
export const LIVE_FEED_BUCKET = 'xlivefeed';

if (import.meta.main) {
  const [orgId = ''] = Bun.argv.slice(2);
  const url = Bun.env['TEST_NATS_URL'] ?? '';
  const transport = new NatsTransport({ url, bucket: LIVE_FEED_BUCKET });
  await transport.connect();
  // What `startServices` does in every role.
  installChannelTransport(transport);
  await publishChannelEvent(declareLiveFeed(), { orgId }, { kind: 'delivered', pid: process.pid });
  await transport.close();
}
