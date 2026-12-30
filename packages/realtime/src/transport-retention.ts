// Shared storage limits, independent of how a transport implements expiry.
import { PresenceTtlExceededError } from './errors';
import type { Transport, TransportSet } from './fanout';

export const POSITION_RETENTION_MS = 24 * 60 * 60 * 1_000;

export const presenceMaxAgeMs = (ttlMs: number): number => Math.max(ttlMs, 60_000);

export function assertSetTtl(ttlMs: number, maxAgeMs: number): void {
  if (ttlMs > maxAgeMs) throw new PresenceTtlExceededError(ttlMs, maxAgeMs);
}

export const retainedSet = (transport: Transport): TransportSet =>
  transport.retained ?? transport.shared;
