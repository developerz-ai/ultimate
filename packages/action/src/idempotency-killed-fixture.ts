// TEST-ONLY. A pod killed inside a keyed handler: run as its own process by
// `idempotency-lease.live.test.ts`, it commits one charge under the key, says so, and never returns.

import { postgresClient } from '@ultimat3/db';
import { postgresUnderTest, txHarness } from './idempotency-tx-fixture';

/** What the parent waits for: the write is durable and the record in flight. */
export const KILL_ME = 'kill me now';

if (import.meta.main) {
  const [url = '', key = '', id = ''] = Bun.argv.slice(2);
  const client = postgresClient({ url, role: 'web', profile: { max: 2 } });
  const harness = await txHarness(client, await postgresUnderTest(client));
  await harness.chargeAutocommit(key, id, async () => {
    process.stdout.write(`${KILL_ME}\n`);
    await new Promise(() => undefined);
  });
}
