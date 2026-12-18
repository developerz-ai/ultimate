// Single responsibility: notice the moment the `nats` library's READER dies on a byte it cannot
// parse, so the connection is replaced at once instead of at the next missed ping.
//
// nats@2.29.3 reads the socket in a detached loop (`protocol.js`, `dial()`): a parser throw ends
// that loop with a `console.log("reader closed")` and nothing else. The socket stays open, the
// library still says `connected`, publishes still go out — and every message for this client is
// unread until the ping timer gives up on it (`PING_INTERVAL_MS` × `MAX_PINGS_OUT`). Observed in
// production as `parse error [0]` followed by `live.change_gap` some ten seconds later.

/** The parser the library builds per dial, reduced to the one method the watch wraps. */
interface Parser {
  parse(buf: Uint8Array): void;
}

const isParser = (value: unknown): value is Parser =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { parse?: unknown }).parse === 'function';

/**
 * Wraps `connection.protocol.parser.parse` — the current parser and each one the library assigns
 * on a later dial (`resetOutbound()`) — so a throw is told to `failed` and then rethrown: the
 * library's own loop still ends as it did. Internals, read like `protocolUp` reads them: a library
 * that moved them answers `false` and the ping is the detector again, which is the behaviour
 * before this file.
 */
export function watchReader(connection: object, failed: (error: unknown) => void): boolean {
  const protocol: unknown = Reflect.get(connection, 'protocol');
  if (typeof protocol !== 'object' || protocol === null) return false;
  const watched = (parser: unknown): unknown => {
    if (!isParser(parser)) return parser;
    const parse = parser.parse;
    parser.parse = (buf: Uint8Array): void => {
      try {
        parse.call(parser, buf);
      } catch (error) {
        failed(error);
        throw error;
      }
    };
    return parser;
  };
  let current = watched(Reflect.get(protocol, 'parser'));
  return Reflect.defineProperty(protocol, 'parser', {
    configurable: true,
    enumerable: true,
    get: () => current,
    set: (next: unknown) => {
      current = watched(next);
    },
  });
}

/**
 * What a log may say about the loss. The library's message is `<label> [<state>]: <the rest of
 * the buffer>` — and the rest of the buffer is other messages' PAYLOADS, row images included. Only
 * the label and the state survive, plus how many bytes were thrown away.
 */
export function framingLoss(error: unknown): string {
  if (!(error instanceof Error)) return 'the reader stopped on a value that is not an Error';
  const message = error.message;
  const colon = message.indexOf(':');
  const label = colon === -1 ? message : message.slice(0, colon);
  const dropped = colon === -1 ? 0 : message.length - colon - 1;
  return `the reader lost the protocol framing (${label}; ~${dropped} chars of buffered input discarded)`;
}
