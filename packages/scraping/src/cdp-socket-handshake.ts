// One responsibility: the HTTP half of the remote CDP leg's WebSocket (`cdp-socket.ts`) — the
// upgrade request it writes and the verdict on the response head it reads (RFC 6455 §4.1). Pure
// strings in and out; the socket and the frames are elsewhere.

const ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** A response head longer than this is no WebSocket upgrade, and is not buffered further. */
export const UPGRADE_HEAD_MAX_BYTES = 16 * 1024;

/**
 * The headers this client writes itself. A caller's header of the same name would change what the
 * handshake means — a second `Host`, an extension the frame reader cannot decode — so it is
 * refused, never merged.
 */
const HANDSHAKE_HEADERS = new Set([
  'host',
  'upgrade',
  'connection',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-protocol',
  'sec-websocket-accept',
  'content-length',
  'transfer-encoding',
]);

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * Why `headers` cannot ride the upgrade, or `undefined` when they can: a name that is no HTTP
 * token or is one of the handshake's own, or a value with a control character (a CR/LF would
 * write a header of the value's choosing). The value is never quoted back — it may be a token.
 */
export const headersProblem = (headers: Readonly<Record<string, unknown>>): string | undefined => {
  for (const [name, value] of Object.entries(headers)) {
    if (!TOKEN.test(name)) return `headers names ${JSON.stringify(name)}, which is no header name`;
    if (HANDSHAKE_HEADERS.has(name.toLowerCase())) {
      return `headers sets ${name}, which the WebSocket handshake writes itself`;
    }
    if (typeof value !== 'string') return `headers.${name} is not a string`;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters ARE the check.
    if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value)) {
      return `headers.${name} carries a control character`;
    }
  }
  return undefined;
};

const base64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));

/** Percent-decoded userinfo, or `undefined` when it is not valid percent-encoding. */
const decoded = (part: string): string | undefined => {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
};

/**
 * The upgrade request, or why it cannot be written. Path and query only on the request line — a
 * provider's token lives there — and userinfo as Basic auth, as `ws` sends it, unless the caller's
 * own `Authorization` header says otherwise. A refusal never quotes the URL or a header value.
 */
export const upgradeRequest = (
  url: URL,
  key: string,
  headers: Readonly<Record<string, string>>,
): { readonly request: string } | { readonly refused: string } => {
  const problem = headersProblem(headers);
  if (problem !== undefined) return { refused: problem };
  const lines = [
    `GET ${url.pathname}${url.search} HTTP/1.1`,
    `Host: ${url.host}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
  ];
  const own = Object.keys(headers).some((name) => name.toLowerCase() === 'authorization');
  if (!own && (url.username !== '' || url.password !== '')) {
    const user = decoded(url.username);
    const password = decoded(url.password);
    if (user === undefined || password === undefined) {
      return { refused: "the endpoint's userinfo is not valid percent-encoding" };
    }
    lines.push(`Authorization: Basic ${base64(new TextEncoder().encode(`${user}:${password}`))}`);
  }
  for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
  return { request: `${lines.join('\r\n')}\r\n\r\n` };
};

/** Every comma-separated token of every `name:` line in the head, lower-cased. */
const tokensOf = (head: string, name: string): string[] =>
  head
    .split('\r\n')
    .slice(1)
    .filter((line) => line.toLowerCase().startsWith(`${name}:`))
    .flatMap((line) => line.slice(name.length + 1).split(','))
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token !== '');

/**
 * The verdict on a complete response head: `undefined` when it upgraded. The status is reported
 * as its NUMBER only: a reason phrase is the peer's free text, and one that reflects the request
 * would carry the Basic credential into the attach error.
 */
export const refusedUpgrade = (head: string, key: string): string | undefined => {
  const status = /^HTTP\/1\.1 (\d{3})(?: |$)/.exec(head.split('\r\n')[0] ?? '')?.[1];
  if (status !== '101') {
    return status === undefined
      ? 'the WebSocket upgrade was answered with no HTTP/1.1 status line'
      : `the WebSocket upgrade was answered with HTTP status ${status}`;
  }
  if (!tokensOf(head, 'upgrade').includes('websocket')) {
    return 'the WebSocket upgrade was answered without Upgrade: websocket';
  }
  if (!tokensOf(head, 'connection').includes('upgrade')) {
    return 'the WebSocket upgrade was answered without Connection: Upgrade';
  }
  // None was requested, so any is one the frame reader cannot honour (RFC 6455 §4.1, steps 5-6).
  if (tokensOf(head, 'sec-websocket-extensions').length > 0) {
    return 'the WebSocket upgrade accepted an extension that was never requested';
  }
  if (tokensOf(head, 'sec-websocket-protocol').length > 0) {
    return 'the WebSocket upgrade chose a subprotocol that was never requested';
  }
  const expected = new Bun.CryptoHasher('sha1').update(key + ACCEPT_GUID).digest('base64');
  const accept = /^sec-websocket-accept:\s*(\S+)\s*$/im.exec(head)?.[1];
  return accept === expected
    ? undefined
    : 'the WebSocket upgrade carried a wrong Sec-WebSocket-Accept';
};

/** Where the response head ends (the `\r\n\r\n`), or -1 while it has not arrived. */
export const headEnd = (bytes: Uint8Array): number => {
  for (let i = 0; i + 3 < bytes.length; i += 1) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return i;
    }
  }
  return -1;
};
