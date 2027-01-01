// Readers of a request before any handler runs: headers, the URL, cookies, the body's decoding and
// what sign-in reads. Everything here is reachable with no session.

import { postedActionInput } from '../../packages/admin/src/action-input';
import { decodeAdminCursor } from '../../packages/admin/src/pagination';
import { parseApiKey } from '../../packages/auth/src/api-keys';
import { isRegisteredRedirect } from '../../packages/auth/src/authorization-server-request';
import { decodeCbor } from '../../packages/auth/src/cbor';
import { normaliseEmail } from '../../packages/auth/src/email';
import { normaliseUserCode } from '../../packages/auth/src/grant-device';
import { decodeIdToken } from '../../packages/auth/src/id-token';
import { decodeOidcState } from '../../packages/auth/src/identity-provider-oidc';
import { decodeJwtSegment } from '../../packages/auth/src/json';
import { decodeJwtHeader } from '../../packages/auth/src/jwks';
import { normaliseHandle } from '../../packages/auth/src/login-identity';
import { passkeyLabel } from '../../packages/auth/src/passkey-label';
import { exclusiveC14n } from '../../packages/auth/src/saml-c14n';
import { parseSamlMetadata } from '../../packages/auth/src/saml-metadata';
import { MAX_XML_LENGTH, parseXml } from '../../packages/auth/src/saml-xml';
import { parseSessionToken } from '../../packages/auth/src/session';
import {
  parseAttestationObject,
  parseAuthenticatorData,
  parseClientData,
} from '../../packages/auth/src/webauthn-data';
import {
  CLIENT_ERRORS_MAX_BODY_BYTES,
  clientErrorsRoutes,
} from '../../packages/cli/src/client-errors-routes';
import { classifyAddress } from '../../packages/core/src/address-class';
import { defineConfig } from '../../packages/core/src/config';
import { readCookie, readCookies } from '../../packages/core/src/cookie';
import { decodeCursor } from '../../packages/core/src/cursor';
import { splitLocalePath } from '../../packages/core/src/locale-path';
import { parseTraceparent } from '../../packages/core/src/telemetry';
import { parseWebhookSignatureHeader } from '../../packages/core/src/webhook-signature';
import { nextAfterSignIn } from '../../packages/http/src/auth-redirect';
import { bearerTokenOf } from '../../packages/http/src/bearer-mount';
import { parseByteRange } from '../../packages/http/src/byte-range';
import { offersSharedCache } from '../../packages/http/src/cache-policy';
import { finalizeCacheHeaders } from '../../packages/http/src/cache-stage';
import { isPrecodable } from '../../packages/http/src/compress-precode';
import { defineHttpConfig, stripBasePath } from '../../packages/http/src/config';
import { type RequestContext, requestContext } from '../../packages/http/src/context';
import { compressibleKind, negotiateCoding } from '../../packages/http/src/etag-form';
import { forwardedProto, forwardedValue } from '../../packages/http/src/forwarded';
import { dropVary } from '../../packages/http/src/locale-prefix';
import { etagMatches } from '../../packages/http/src/object-response';
import { peerIdentity } from '../../packages/http/src/peer-identity';
import { UltimateRequest } from '../../packages/http/src/request';
import { charsetOf } from '../../packages/http/src/request-charset';
import { addVary } from '../../packages/http/src/response';
import { canonicalPath, decodeSegment, normalizePath } from '../../packages/http/src/route-path';
import { httpRouter, matchRoute, type Route } from '../../packages/http/src/router';
import { negotiateLocale } from '../../packages/i18n/src/locales';
import { bearerToken as mcpBearerToken } from '../../packages/mcp/src/transport-http';
import { t } from '../../packages/schema/src/index';
import type { InputRow } from './input-growth-row';
import { BODY_LIMIT, HEADER_LIMIT, octets, settle, utf8 } from './input-growth-row';

/** An action whose one input is typed as JSON, under names no schema says. */
const TYPED_JSON = {
  name: 'orgs.label',
  input: t.object({ labels: t.record(t.string) }),
};

const route = (path: string): Route => ({
  method: 'GET',
  path,
  handler: () => new Response(),
  meta: { name: path, auth: 'public' },
});
const routes = httpRouter([route('/posts/:id/comments/:comment'), route('/files/*path')]);
const config = defineHttpConfig({
  rateLimit: { scope: 'process' },
  trustProxy: true,
  trustedProxyHops: 2,
  trustClientCertHeader: true,
});

const context = (url: string, method: string): RequestContext =>
  requestContext({ url: new URL(url, 'http://app.test'), method, role: 'web', config });

const posted = (body: string, type: string): UltimateRequest =>
  new UltimateRequest(
    new Request('http://app.test/', { method: 'POST', body, headers: { 'content-type': type } }),
    context('/', 'POST'),
  );

const { clientErrors } = defineConfig({
  name: 'app',
  clientErrors: { enabled: true, anonymous: true },
});
const reports = clientErrorsRoutes(clientErrors).find(({ method }) => method === 'POST');

const answer = (cacheControl: string): Response =>
  new Response(null, { headers: { 'cache-control': cacheControl } });

const form = t.object({ title: t.string, size: t.number, address: t.object({ city: t.string }) });
const MULTIPART = 'multipart/form-data; boundary=b';
const PART = '--b\r\ncontent-disposition: form-data; name="a"\r\n\r\n';

/** XML's own markup, for a reader that spells it as character codes. */
const XML_STARTS = ['<a', '<a ', '<a b="', '<a>', '<!DOCTYPE a ['];
const XML_PUMPS = [
  '<',
  '<a>',
  '<a ',
  '</a>',
  ' b="c"',
  '&',
  '&amp;',
  '&#0',
  '<!--',
  '-->',
  '<?',
  '?>',
];

export const WEB_ROWS: readonly InputRow[] = [
  {
    name: 'Cookie header',
    reads: ['packages/core/src/cookie.ts#readCookie', 'packages/core/src/cookie.ts#readCookies'],
    limit: HEADER_LIMIT,
    run: (text) => [readCookies(text), readCookie(text, 'session')],
    pumps: ['a=b;', 'a=%;', 'a="'],
  },
  {
    name: 'Accept-Language header',
    reads: [
      'packages/i18n/src/locales.ts#parseAcceptLanguage',
      'packages/i18n/src/locales.ts#negotiateLocale',
      'packages/i18n/src/locales.ts#normalizeLocale',
    ],
    limit: HEADER_LIMIT,
    run: (text) => negotiateLocale(text, ['en', 'zh-hant'], 'en'),
    starts: ['en;q=', 'en;'],
    pumps: ['en,', 'en;q=0.1,', ';q=1'],
  },
  {
    name: 'Accept-Encoding header',
    reads: [
      'packages/http/src/etag-form.ts#negotiateCoding',
      'packages/http/src/etag-form.ts#negotiateFrom',
    ],
    limit: HEADER_LIMIT,
    run: negotiateCoding,
    pumps: ['gzip,', 'gzip;q=0.1,', ';q=1'],
  },
  {
    name: 'Cache-Control a handler or an upstream declares',
    reads: [
      'packages/http/src/cache-policy.ts#offersSharedCache',
      'packages/http/src/cache-stage.ts#finalizeCacheHeaders',
      'packages/http/src/compress-precode.ts#isPrecodable',
      'packages/http/src/etag-form.ts#compressibleKind',
    ],
    limit: HEADER_LIMIT,
    run: (text) => {
      offersSharedCache(text);
      const response = answer(text);
      isPrecodable(response.headers);
      compressibleKind(new Headers({ 'cache-control': text, 'content-type': 'text/html' }), false);
      finalizeCacheHeaders(response, context('/', 'GET'));
    },
    starts: ['public,'],
    pumps: ['private,', ', ', 'no-store'],
  },
  {
    name: 'Vary an upstream declares',
    reads: ['packages/http/src/locale-prefix.ts#dropVary', 'packages/http/src/response.ts#addVary'],
    limit: HEADER_LIMIT,
    run: (text) => {
      const response = new Response(null, { headers: { vary: text } });
      addVary(response, ['cookie', 'accept']);
      dropVary(response, 'accept-language');
    },
    pumps: ['accept-language,', ', '],
  },
  {
    name: 'Range header',
    reads: ['packages/http/src/byte-range.ts#parseByteRange'],
    limit: HEADER_LIMIT,
    run: (text) => parseByteRange(text, 1000),
    starts: ['bytes=', 'bytes=0-'],
  },
  {
    name: 'If-None-Match header',
    reads: ['packages/http/src/object-response.ts#etagMatches'],
    limit: HEADER_LIMIT,
    run: (text) => etagMatches(text, '"a"'),
    pumps: ['W/"a",', 'W/'],
  },
  {
    name: 'Authorization header',
    reads: [
      'packages/http/src/bearer-mount.ts#bearerTokenOf',
      'packages/mcp/src/transport-http.ts#bearerToken',
    ],
    limit: HEADER_LIMIT,
    run: (text) => {
      bearerTokenOf(text);
      mcpBearerToken(new Request('http://app.test/', { headers: { authorization: text } }));
    },
    starts: ['Bearer', 'Bearer a'],
  },
  {
    name: 'Forwarded address, scheme and client certificate',
    reads: [
      'packages/http/src/forwarded.ts#forwardedValue',
      'packages/http/src/forwarded.ts#forwardedProto',
      'packages/http/src/peer-identity.ts#peerIdentity',
      'packages/core/src/address-class.ts#classifyAddress',
    ],
    limit: HEADER_LIMIT,
    run: (text) => {
      forwardedValue(text, 2);
      forwardedProto(text, 2);
      classifyAddress(text);
      const headers = new Headers({ 'x-forwarded-client-cert': text });
      return peerIdentity({ headers, config, socketAddress: '10.0.0.1', urlProtocol: 'http:' });
    },
    starts: ['URI=a;Subject="'],
    pumps: ['URI=a;', '\\"', 'a="b",', '1.', ':', '0:'],
  },
  {
    name: 'traceparent header',
    reads: ['packages/core/src/telemetry.ts#parseTraceparent'],
    limit: HEADER_LIMIT,
    run: parseTraceparent,
    starts: ['00-'],
  },
  {
    name: 'Webhook signature header',
    reads: ['packages/core/src/webhook-signature.ts#parseWebhookSignatureHeader'],
    limit: HEADER_LIMIT,
    run: parseWebhookSignatureHeader,
    pumps: ['t=1,', 'v1=a,'],
  },
  {
    name: 'Request path',
    reads: [
      'packages/http/src/router.ts#matchRoute',
      'packages/http/src/route-path.ts#normalizePath',
      'packages/http/src/route-path.ts#decodeSegment',
      'packages/http/src/route-path.ts#canonicalPath',
      'packages/http/src/config.ts#stripBasePath',
      'packages/core/src/locale-path.ts#splitLocalePath',
    ],
    limit: HEADER_LIMIT,
    run: (text) => {
      matchRoute(routes, 'GET', text);
      normalizePath(text);
      canonicalPath(text);
      decodeSegment(text);
      stripBasePath(text, '/app');
      splitLocalePath(text, ['en', 'es'], 'en');
    },
    starts: ['/', '/files/', '/posts/'],
    pumps: ['/', '//', '/a', '/%', '%41', '%', '/../', '/posts/1/comments'],
  },
  {
    name: 'Where to go after sign-in',
    reads: ['packages/http/src/auth-redirect.ts#nextAfterSignIn'],
    limit: HEADER_LIMIT,
    run: (text) => nextAfterSignIn(text, '/'),
    starts: ['/'],
    pumps: ['/.', '/..', '/é'],
  },
  {
    name: 'Query string and urlencoded body, coerced to a schema',
    reads: ['packages/http/src/request.ts#UltimateRequest'],
    also: ['packages/http/src/form-fields.ts', 'packages/schema/src/coerce.ts'],
    limit: BODY_LIMIT,
    run: (text) => posted(text, 'application/x-www-form-urlencoded').bodyCoerced(form),
    starts: ['title='],
    pumps: ['a=b&', 'a&', 'title=a&', 'address.a=b&', '%41', '%', '+'],
  },
  {
    name: 'JSON body, parsed by a schema',
    reads: ['packages/http/src/request.ts#UltimateRequest'],
    limit: BODY_LIMIT,
    run: (text) => posted(text, 'application/json').body(form),
    starts: ['{"title":"', '['],
    pumps: ['"a":1,', '[', '{"a":', '1,', '\\u0000'],
  },
  {
    name: 'Multipart body',
    reads: ['packages/http/src/request.ts#UltimateRequest'],
    limit: BODY_LIMIT,
    run: (text) => posted(text, MULTIPART).bodyRaw(),
    starts: [PART, '--b\r\n', '--b\r\ncontent-disposition: form-data; name="a'],
    pumps: ['--b\r\n', '--b', '\r\n--', PART, 'a: b\r\n', '; a="b"'],
  },
  {
    name: 'An error report a browser posts',
    reads: ['packages/cli/src/client-errors-routes.ts#clientErrorsRoutes'],
    limit: CLIENT_ERRORS_MAX_BODY_BYTES,
    run: (text) => {
      // `kind` is wrong on purpose: every other field is read, and nothing is filed.
      const fields = { message: text, path: text, build: text, stack: text, island: text };
      const url = 'http://app.test/_client-errors';
      const ctx = context(url, 'POST');
      const headers = { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
      const body = JSON.stringify({ kind: 'none', ...fields });
      const raw = new Request(url, { method: 'POST', body, headers });
      return reports?.handler(new UltimateRequest(raw, ctx), ctx);
    },
    starts: ['/'],
    pumps: ['a-', '/a'],
  },
  {
    name: 'Content-Type header',
    reads: ['packages/http/src/request-charset.ts#charsetOf'],
    also: ['packages/http/src/request.ts'],
    limit: HEADER_LIMIT,
    run: charsetOf,
    starts: ['text/plain;', 'text/plain; charset="'],
  },
  {
    name: 'JSON typed into an admin action, drawn back on its form',
    reads: ['packages/admin/src/action-input.ts#postedActionInput'],
    limit: BODY_LIMIT,
    run: (text) => postedActionInput(TYPED_JSON, { 'input.labels': text }),
    starts: ['{"', 'api'],
    pumps: ['a', 'a"', '"', ' ', 'a :', '"a": ', '-', '$'],
  },
  {
    name: 'Pagination cursor',
    reads: [
      'packages/core/src/cursor.ts#decodeCursor',
      'packages/admin/src/pagination.ts#decodeAdminCursor',
    ],
    limit: HEADER_LIMIT,
    run: (text) => {
      settle(() => decodeCursor(text, 'posts'));
      decodeAdminCursor({ name: 'posts' }, text);
    },
    starts: ['a.'],
  },
  {
    name: 'Session token, API key and device code',
    reads: [
      'packages/auth/src/session.ts#parseSessionToken',
      'packages/auth/src/api-keys.ts#parseApiKey',
      'packages/auth/src/grant-device.ts#normaliseUserCode',
    ],
    limit: HEADER_LIMIT,
    run: (text) => [parseSessionToken(text), parseApiKey(text), normaliseUserCode(text)],
    starts: ['x_live_a_'],
  },
  {
    name: 'E-mail, handle and passkey label typed at sign-in',
    reads: [
      'packages/auth/src/email.ts#normaliseEmail',
      'packages/auth/src/login-identity.ts#normaliseHandle',
      'packages/auth/src/passkey-label.ts#passkeyLabel',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      t.email.safeParse(text);
      normaliseEmail(text);
      normaliseHandle(text);
      passkeyLabel(text);
    },
    starts: ['a@b.'],
    pumps: ['a.', '.a', '@', 'a@'],
  },
  {
    name: 'JWT, ID token and the sign-in cookie',
    reads: [
      'packages/auth/src/jwks.ts#decodeJwtHeader',
      'packages/auth/src/json.ts#decodeJwtSegment',
      'packages/auth/src/id-token.ts#decodeIdToken',
      'packages/auth/src/identity-provider-oidc.ts#decodeOidcState',
    ],
    limit: HEADER_LIMIT,
    run: (text) => {
      decodeJwtHeader(text);
      decodeJwtSegment(btoa(JSON.stringify({ sub: text.replace(/[^ -~]/g, '') })));
      settle(() => decodeIdToken('google', `a.${text}.a`));
      settle(() => decodeOidcState('google', text));
      const fields = { state: text, nonce: text, verifier: text, redirectUri: text };
      decodeOidcState('google', JSON.stringify({ ...fields, authorizeUrl: text, issuedAt: 1 }));
    },
  },
  {
    name: 'OAuth redirect_uri',
    reads: ['packages/auth/src/authorization-server-request.ts#isRegisteredRedirect'],
    limit: HEADER_LIMIT,
    run: (text) => isRegisteredRedirect(['http://localhost/cb'], text),
    starts: ['http://localhost', 'http://localhost:1/'],
  },
  {
    name: 'SAML response and metadata',
    reads: [
      'packages/auth/src/saml-xml.ts#parseXml',
      'packages/auth/src/saml-c14n.ts#exclusiveC14n',
      'packages/auth/src/saml-metadata.ts#parseSamlMetadata',
    ],
    limit: MAX_XML_LENGTH,
    run: (text) => {
      const parsed = parseXml(text);
      if (parsed.ok) exclusiveC14n(parsed.root);
      parseSamlMetadata(text);
    },
    starts: XML_STARTS,
    pumps: XML_PUMPS,
  },
  {
    name: 'Passkey attestation and client data',
    reads: [
      'packages/auth/src/cbor.ts#decodeCbor',
      'packages/auth/src/cbor.ts#decodeCborItem',
      'packages/auth/src/webauthn-data.ts#parseAttestationObject',
      'packages/auth/src/webauthn-data.ts#parseAuthenticatorData',
      'packages/auth/src/webauthn-data.ts#parseClientData',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      const bytes = octets(text);
      decodeCbor(bytes);
      parseAttestationObject(bytes);
      parseAuthenticatorData(bytes);
      parseClientData(utf8(JSON.stringify({ type: text, origin: text, challenge: text })));
    },
    // Major types 2 to 5 with every length width: byte string, text, array, map.
    pumps: ['\x81', '\xa1\x01', '\x5a', '\x7a', '\x98\x40', '\xb8\x40', '\x41', '\x9a'],
  },
];
