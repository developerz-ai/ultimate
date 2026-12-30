// Single responsibility: the streams the in-memory broker (`nats-fake.ts`) holds, and how it reads the
// json bodies that declare and query them.

const decoder = new TextDecoder();
const NS_PER_MS = 1_000_000;

export interface StreamRecord {
  readonly name: string;
  readonly config: Record<string, unknown>;
  readonly subjects: readonly string[];
  /** `max_msgs_per_subject: 1` — a write replaces the subject's current message rather than logging. */
  readonly history1: boolean;
  /** `max_age`, as milliseconds: the whole-stream ceiling over every per-message TTL. */
  readonly maxAgeMs: number | undefined;
}

/** A request body is always json here; anything unreadable is treated as `{}`, as the server does. */
export const bodyOf = (payload: Uint8Array): Record<string, unknown> => {
  const text = decoder.decode(payload);
  if (text === '') return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
};

export const stringList = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

export const numberOr = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

/** `max_age` in milliseconds; `undefined` for a stream with none. */
export const ageMs = (config: Record<string, unknown>): number | undefined => {
  const age = numberOr(config['max_age'], 0);
  return age > 0 ? age / NS_PER_MS : undefined;
};

/** A stream as `config` declares it, whether a create or an update says so. */
export const streamRecord = (name: string, config: Record<string, unknown>): StreamRecord => ({
  name,
  config,
  subjects: stringList(config['subjects']),
  history1: config['max_msgs_per_subject'] === 1,
  maxAgeMs: ageMs(config),
});
