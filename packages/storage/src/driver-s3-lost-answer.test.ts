// The real `Bun.S3Client` and the real `fetch` over a socket whose answer never comes. Bun names its
// own dead connections `S3Error`, exactly as it names a provider's refusal, and no fake says so: a
// `put()` that had stored its object was reported as `X_STORAGE_PUT_FAILED`.

import { afterEach, describe, expect, test } from 'bun:test';
import { isUltimateError, markListening } from '@ultimat3/core';
import type { PutOptions, StorageDriver } from './driver';
import { s3Driver } from './driver-s3';
import { bytesOf, catchError, FAKE_ENV } from './driver-s3-fixture';
import { isAnswered } from './driver-s3-settle';
import { writeOutcomeUnknown } from './errors-stream';

const KEY = 'org/org-1/a.bin';

/** What the server does with a PUT: answers it, or stores it (or not) and closes without a word. */
type OnPut = 'answer' | 'store-then-close' | 'close' | 'garble' | 'deny';

interface Stored {
  readonly body: string;
  readonly headers: ReadonlyMap<string, string>;
}

const md5 = (text: string): string => new Bun.CryptoHasher('md5').update(text).digest('hex');
/** Every header but the ones that describe the message rather than the object. */
const answer = (status: string, headers: Readonly<Record<string, string>> = {}, body = '') =>
  `HTTP/1.1 ${status}\r\n${Object.entries({ 'content-length': String(body.length), ...headers })
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join('')}\r\n${body}`;

/** The smallest S3 a socket can be: PUT, CopyObject and HEAD of a key, in memory. */
function lossyS3() {
  const store = new Map<string, Stored>();
  const puts: string[] = [];
  const state: { onPut: OnPut } = { onPut: 'answer' };
  const listener = Bun.listen<{ text: string }>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        socket.data = { text: '' };
      },
      data(socket, chunk) {
        socket.data.text += new TextDecoder('latin1').decode(chunk);
        const { text } = socket.data;
        const end = text.indexOf('\r\n\r\n');
        if (end === -1) return;
        const [line = '', ...rows] = text.slice(0, end).split('\r\n');
        const headers = new Map(
          rows.map((row): [string, string] => {
            const colon = row.indexOf(':');
            return [row.slice(0, colon).toLowerCase(), row.slice(colon + 1).trim()];
          }),
        );
        const body = text.slice(end + 4);
        if (body.length < Number(headers.get('content-length') ?? 0)) return;
        socket.data.text = '';
        const [method = '', target = ''] = line.split(' ');
        const key = decodeURIComponent(target.split('?')[0] ?? '').replace('/b/', '');
        if (method === 'HEAD') {
          const held = store.get(key);
          if (held === undefined) return void socket.write(answer('404 Not Found'));
          const kept = [...held.headers].filter(([name]) =>
            /^(content-type|x-amz-meta-)/.test(name),
          );
          const head = { ...Object.fromEntries(kept), etag: `"${md5(held.body)}"` };
          return void socket.write(
            answer('200 OK', { ...head, 'content-length': String(held.body.length) }),
          );
        }
        puts.push(headers.get('content-type') ?? '');
        if (state.onPut === 'deny') {
          const refusal =
            '<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>';
          return void socket.write(answer('403 Forbidden', {}, refusal));
        }
        if (state.onPut !== 'close') {
          const from = decodeURIComponent(headers.get('x-amz-copy-source') ?? '').replace(
            '/b/',
            '',
          );
          store.set(key, store.get(from) ?? { body, headers });
        }
        if (state.onPut === 'answer') return void socket.write(answer('200 OK', { etag: '"x"' }));
        if (state.onPut === 'garble') socket.write('not http at all\r\n\r\n');
        socket.end();
      },
    },
  });
  const endpoint = `http://127.0.0.1:${listener.port}`;
  const disk = s3Driver({ bucket: 'b', endpoint, region: 'auto', env: FAKE_ENV });
  // The signed path is a `fetch`, which the test preload seals: this process's own server is let by.
  const release = markListening(endpoint);
  return { store, puts, state, disk, stop: () => listener.stop(true), release };
}

let server = lossyS3();
afterEach(() => {
  server.stop();
  server.release();
  server = lossyS3();
});

const codeOf = (caught: unknown): string =>
  isUltimateError(caught) ? caught.code : `not-a-coded-error: ${String(caught)}`;
const put = (disk: StorageDriver, options?: PutOptions) => disk.put(KEY, bytesOf('hello'), options);

describe.each([
  ['the Bun client', undefined],
  ['the Bun client, a type it respells', { contentType: 'text/plain' }],
  ['the signed PUT', { contentType: 'text/plain', serverSideEncryption: { algorithm: 'AES256' } }],
] as const)('a put() through %s', (_transport, options) => {
  test.each(['store-then-close', 'garble'] as const)('stored, then %s: resolves', async (onPut) => {
    server.state.onPut = onPut;
    expect((await put(server.disk, options)).size).toBe(5);
  });

  test('closed before it was stored: unknown, never a refusal, and says what to compare', async () => {
    server.state.onPut = 'close';
    const caught = await catchError(() => put(server.disk, options));
    expect(codeOf(caught)).toBe('X_STORAGE_WRITE_OUTCOME_UNKNOWN');
    expect(isUltimateError(caught) ? caught.meta : undefined).toMatchObject({
      sentSize: 5,
      sentEtag: md5('hello'),
    });
  });

  test('a server that is not there: nothing can say, and nothing claims it was sent', async () => {
    server.stop();
    const caught = await catchError(() => put(server.disk, options));
    expect(codeOf(caught)).toBe('X_STORAGE_WRITE_OUTCOME_UNKNOWN');
    expect(isUltimateError(caught) ? caught.cause : '').not.toContain('was sent');
  });

  test('refused by the provider: still the refusal, and sent once', async () => {
    server.state.onPut = 'deny';
    expect(codeOf(await catchError(() => put(server.disk, options)))).toBe('X_STORAGE_PUT_FAILED');
    expect(server.puts).toHaveLength(1);
  });
});

test('another object at the key is not the one sent: unknown', async () => {
  await server.disk.put(KEY, bytesOf('older'));
  server.state.onPut = 'close';
  expect(codeOf(await catchError(() => put(server.disk)))).toBe('X_STORAGE_WRITE_OUTCOME_UNKNOWN');
  expect(server.store.get(KEY)?.body).toBe('older');
});

describe('a copy()', () => {
  test('landed and never answered: resolves', async () => {
    await put(server.disk);
    server.state.onPut = 'store-then-close';
    expect((await server.disk.copy(KEY, 'org/org-1/b.bin')).size).toBe(5);
  });

  test('never landed: unknown, never a refusal', async () => {
    await put(server.disk);
    server.state.onPut = 'close';
    const caught = await catchError(() => server.disk.copy(KEY, 'org/org-1/b.bin'));
    expect(codeOf(caught)).toBe('X_STORAGE_WRITE_OUTCOME_UNKNOWN');
  });

  test('never landed over the same bytes with other metadata: unknown', async () => {
    await server.disk.put(KEY, bytesOf('hello'), { metadata: { run: 'new' } });
    await server.disk.put('org/org-1/b.bin', bytesOf('hello'), { metadata: { run: 'old' } });
    server.state.onPut = 'close';
    const caught = await catchError(() => server.disk.copy(KEY, 'org/org-1/b.bin'));
    expect(codeOf(caught)).toBe('X_STORAGE_WRITE_OUTCOME_UNKNOWN');
  });
});

// The charset Bun adds is what a browser reads the object by, so it goes out as it always has, and a
// lost answer is looked for under the type that was stored rather than the one that was written.
test.each([
  ['text/plain', 'text/plain;charset=utf-8'],
  ['text/html', 'text/html;charset=utf-8'],
  ['text/css', 'text/css;charset=utf-8'],
  ['text/javascript', 'text/javascript;charset=utf-8'],
  ['application/javascript', 'text/javascript;charset=utf-8'],
  ['text/jsx', 'text/javascript;charset=utf-8'],
  ['application/json', 'application/json;charset=utf-8'],
  ['application/x-www-form-urlencoded', 'application/x-www-form-urlencoded;charset=UTF-8'],
  ['text/plain; charset=iso-8859-1', 'text/plain; charset=iso-8859-1'],
  ['TEXT/CSV', 'text/csv'],
  ['image/png', 'image/png'],
])('%s goes out as %s, and stored with no answer it resolves', async (contentType, sent) => {
  server.state.onPut = 'store-then-close';
  expect((await put(server.disk, { contentType })).contentType).toBe(sent);
  expect(new Set(server.puts)).toEqual(new Set([sent]));
});

// Too slow to provoke here (a timeout is Bun's five minutes); the names are the ones it was seen to use.
test.each([
  ['Timeout', false],
  ['DNSResolveFailed', false],
  ['ConnectionClosed', false],
  ['AccessDenied', true],
  ['UnknownError', true],
])('an S3Error of code %s is an answer: %p', (code, answered) => {
  expect(isAnswered(Object.assign(new TypeError('x'), { name: 'S3Error', code }))).toBe(answered);
});

// KMS part etags make the whole one unknowable, and then `meta` has no `sentEtag` to compare.
test.each([
  ['known', md5('hello'), true],
  ['unknown', undefined, false],
] as const)('an etag that is %s: the fix names only what meta holds', (_which, etag, named) => {
  const { fix, meta } = writeOutcomeUnknown('s3', KEY, 'closed', { size: 5, etag });
  expect(fix.includes('meta.sentEtag')).toBe(named);
  expect('sentEtag' in (meta ?? {})).toBe(named);
  expect(fix).toContain('meta.sentSize');
});
