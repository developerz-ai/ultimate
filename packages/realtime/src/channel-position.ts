// One finite-lived opaque invalidation position per topic, shared even without live bridges.
import type { Topic } from './channel-decl';
import type { Transport } from './fanout';

export const POSITION_RETENTION_MS = 24 * 60 * 60 * 1_000;
const MEMBER = 'position';
const keyOf = (name: Topic): string => `channel-position:${name}`;

async function readPosition(transport: Transport, name: Topic): Promise<string | undefined> {
  const entries = await transport.shared.entries(keyOf(name));
  return entries.find((entry) => entry.member === MEMBER)?.value;
}

export async function advancePosition(transport: Transport, name: Topic): Promise<string> {
  const position = crypto.randomUUID();
  await transport.shared.put(keyOf(name), MEMBER, position, POSITION_RETENTION_MS);
  return position;
}

/** Initialization may race a writer, but always mints a new token, never restores an old one.
 * Capturing precedes the state read, so an initialization overwriting a publish cannot hide it
 * from an earlier capture: that capture's token differs from BOTH writes.
 */
export async function capturePosition(transport: Transport, name: Topic): Promise<string> {
  return (await readPosition(transport, name)) ?? (await advancePosition(transport, name));
}

export type PositionComparison =
  | { readonly verdict: 'unknown' }
  | { readonly verdict: 'changed' | 'unchanged'; readonly position: string };

export async function comparePosition(
  transport: Transport,
  name: Topic,
  captured: string,
): Promise<PositionComparison> {
  const position = await readPosition(transport, name);
  if (!position) return { verdict: 'unknown' };
  return { verdict: position === captured ? 'unchanged' : 'changed', position };
}
