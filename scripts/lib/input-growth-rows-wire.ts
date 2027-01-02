// Readers of a message on a wire that is not a page: a socket frame, an MCP call, a webhook, a CSV,
// a search box, and the schema formats every one of them ends in.

import { parseActionAnswer } from '../../packages/action/src/action-answer';
import { safeDownloadName } from '../../packages/action/src/native-download';
import { remoteTitleOf } from '../../packages/core/src/client-problem';
import { retryAfterSecondsOf } from '../../packages/core/src/client-retry-after';
import { problemOf } from '../../packages/core/src/client-wire';
import { parseColor } from '../../packages/core/src/image/color';
import { jsonbRefusal } from '../../packages/core/src/json-storable';
import { transportText } from '../../packages/core/src/outbound-errors';
import { sseFrameReader, takeFrames } from '../../packages/core/src/sse-frames';
import { redactUrlPassword } from '../../packages/core/src/url-userinfo';
import { reviveWireDates } from '../../packages/core/src/wire-dates';
import { likeMatches } from '../../packages/entity/src/like';
import { searchWords } from '../../packages/entity/src/search-index-memory';
import { parseCsvRecord, splitRecords } from '../../packages/jobs/src/import-format';
import { parseJobCursor } from '../../packages/jobs/src/introspection';
import { parseDeliveryJson } from '../../packages/mail/src/delivery-event';
import { sesDeliveryEvents } from '../../packages/mail/src/delivery-event-ses';
import { isPinnedCertificateUrl, snsTopicRegion } from '../../packages/mail/src/sns-signature';
import { decodeHeader } from '../../packages/mcp/src/protocol-era';
import { assertReadOnlyQuery } from '../../packages/mcp/src/readonly-sql';
import { partAt, partsOf, rankRecipes } from '../../packages/mcp/src/recipe-search';
import { negotiatedVersion } from '../../packages/mcp/src/remote-era';
import { MAX_LISTEN_EVENT_CHARS } from '../../packages/mcp/src/remote-listen';
import {
  parseJson,
  readNotifications,
  readRpcAnswer,
  resourceMetadataOf,
} from '../../packages/mcp/src/remote-wire';
import { DEFAULT_MCP_BODY_LIMIT_BYTES } from '../../packages/mcp/src/transport-http';
import { parseAmount } from '../../packages/money/src/parse-input';
import { tryDecodeBase64Url } from '../../packages/pwa/src/push-bytes';
import { isMarkedPayload } from '../../packages/realtime/src/bus-subject';
import { bearerToken } from '../../packages/realtime/src/device-upgrade';
import {
  DEVICE_FRAME_MAX_BYTES,
  decodeBusMessage,
  decodeDeviceFrame,
  decodeNodeFrame,
} from '../../packages/realtime/src/device-wire';
import { subjectMatches } from '../../packages/realtime/src/fanout';
import { decodeToken } from '../../packages/realtime/src/nats-kv';
import { parseEnvelope } from '../../packages/realtime/src/replicator-envelope';
import { DEFAULT_MAX_FRAME_BYTES } from '../../packages/realtime/src/sync-node-bounds';
import { decode } from '../../packages/realtime/src/sync-protocol';
import { PROTOCOL_VERSION } from '../../packages/realtime/src/wire-version';
import { dispositionName, isAttachment } from '../../packages/render/src/navigation-dom';
import { parseHashedAssetUrl } from '../../packages/render/src/site-assets';
import { t } from '../../packages/schema/src/index';
import { parseCron } from '../../packages/time/src/cron-parse';
import { parseDuration } from '../../packages/time/src/duration';
import { fromIso } from '../../packages/time/src/instant';
import { isValidTimeZone } from '../../packages/time/src/zones';
import { parseFieldPath } from '../../packages/ui/src/form/field-path';
import type { InputRow } from './input-growth-row';
import { BODY_LIMIT, HEADER_LIMIT, settle, utf8 } from './input-growth-row';

const JSON_PUMPS = ['"a":1,', '[', '{"a":', '1,', '"a",', '\\"', '\\u0000'] as const;
const RECIPES = [{ name: 'add-a-page', title: 'Add a page', description: 'A route', steps: [] }];
const link = t.object({ url: t.url, slug: t.slug, at: t.date });

export const WIRE_ROWS: readonly InputRow[] = [
  {
    name: 'A frame a browser sends the sync node',
    reads: ['packages/realtime/src/sync-protocol.ts#decode'],
    also: ['packages/realtime/src/cursor.ts', 'packages/realtime/src/wire-read.ts'],
    limit: DEFAULT_MAX_FRAME_BYTES,
    run: (text) => {
      settle(() => decode(text));
      const target = { kind: 'channel', channel: text, params: { a: text } };
      const frame = { type: 'subscribe', v: PROTOCOL_VERSION, op: 'add', sid: text, target };
      settle(() => decode(JSON.stringify(frame)));
    },
    starts: ['{"type":"hello","buildId":"', '['],
    pumps: JSON_PUMPS,
  },
  {
    name: 'A frame a device sends its host, and one off the bus',
    reads: [
      'packages/realtime/src/device-wire.ts#decodeDeviceFrame',
      'packages/realtime/src/device-wire.ts#decodeNodeFrame',
      'packages/realtime/src/device-wire.ts#decodeBusMessage',
      'packages/realtime/src/device-wire.ts#parseJson',
      'packages/realtime/src/bus-subject.ts#isMarkedPayload',
      'packages/realtime/src/replicator-envelope.ts#parseEnvelope',
    ],
    limit: DEVICE_FRAME_MAX_BYTES,
    run: (text) => {
      decodeDeviceFrame(text);
      decodeDeviceFrame(JSON.stringify({ type: 'response', id: text, frame: 1 }));
      decodeNodeFrame(text);
      decodeBusMessage(JSON.stringify({ kind: 'request', id: text, from: text }));
      isMarkedPayload(text);
      parseEnvelope(text);
    },
    starts: ['{"x-ultimate-app":"', '['],
    pumps: JSON_PUMPS,
  },
  {
    name: 'A device token, a KV key and a subject',
    reads: [
      'packages/realtime/src/device-upgrade.ts#bearerToken',
      'packages/realtime/src/nats-kv.ts#decodeToken',
      'packages/realtime/src/fanout.ts#subjectMatches',
    ],
    limit: HEADER_LIMIT,
    run: (text) => {
      bearerToken(text);
      settle(() => decodeToken(text));
      subjectMatches('a.*.>', text);
    },
    starts: ['Bearer', 'Bearer a'],
    pumps: ['a.', '.'],
  },
  {
    name: "An MCP header and another MCP server's answer",
    reads: [
      'packages/mcp/src/protocol-era.ts#decodeHeader',
      'packages/mcp/src/remote-era.ts#negotiatedVersion',
      'packages/mcp/src/remote-wire.ts#parseJson',
      'packages/mcp/src/remote-wire.ts#readRpcAnswer',
      'packages/mcp/src/remote-wire.ts#readNotifications',
      'packages/mcp/src/remote-wire.ts#resourceMetadataOf',
      'packages/core/src/sse-frames.ts#takeFrames',
    ],
    limit: DEFAULT_MCP_BODY_LIMIT_BYTES,
    run: (text) => {
      decodeHeader(text);
      resourceMetadataOf(text);
      settle(() => negotiatedVersion({ protocolVersion: text }, '', { name: '', url: '' }));
      parseJson(text);
      readRpcAnswer('text/event-stream', text, 1);
      readNotifications('text/event-stream', text);
      takeFrames(text);
    },
    starts: ['=?base64?', 'resource_metadata="', 'data: ', '{"a":'],
    pumps: ['data: a\n\n', 'data: a\n', 'resource_metadata="', '\r\n', 'event:', ':\n'],
  },
  {
    name: 'An event another MCP server streams, in the pieces it arrives in',
    reads: ['packages/core/src/sse-frames.ts#sseFrameReader'],
    limit: MAX_LISTEN_EVENT_CHARS,
    run: (text) => {
      const reader = sseFrameReader(MAX_LISTEN_EVENT_CHARS);
      for (let at = 0; at < text.length; at += 64) reader.push(text.slice(at, at + 64));
    },
    starts: ['data: ', ''],
    pumps: ['x', 'data: a\n', '\r\n', 'data: a\n\n', '\r'],
  },
  {
    name: 'SQL an agent sends to be run read-only',
    reads: ['packages/mcp/src/readonly-sql.ts#assertReadOnlyQuery'],
    also: ['packages/mcp/src/readonly-sql-calls.ts', 'packages/db/src/sql-scan.ts'],
    limit: DEFAULT_MCP_BODY_LIMIT_BYTES,
    run: (text) => {
      settle(() => assertReadOnlyQuery(text));
    },
    starts: ['select ', "select '", 'select $a$', 'select /*', 'explain ('],
    pumps: [
      "''",
      '"',
      '/*',
      '*/',
      '--',
      '--\n',
      '$a$',
      '$',
      'f(',
      'a.',
      'for ',
      'with a as (',
      ';',
      '\\',
    ],
  },
  {
    name: 'What an agent searches the docs for',
    reads: ['packages/mcp/src/recipe-search.ts#rankRecipes'],
    limit: 1000,
    run: (text) => rankRecipes(RECIPES, text),
    pumps: ['ab ', 'page '],
  },
  {
    name: 'The headings of a doc, and the one a link asks for',
    reads: [
      'packages/mcp/src/recipe-search.ts#partsOf',
      'packages/mcp/src/recipe-search.ts#partAt',
    ],
    limit: DEFAULT_MCP_BODY_LIMIT_BYTES,
    run: (text) => {
      const parts = partsOf(text);
      partAt(parts, text);
      partAt(parts, 'a');
    },
    pumps: ['# a\n', '## a\n### b\n', '# a-1\n', '```\n', '`', '#', '%41'],
  },
  {
    name: 'A mail provider webhook body',
    reads: [
      'packages/mail/src/delivery-event.ts#parseDeliveryJson',
      'packages/mail/src/delivery-event-ses.ts#sesDeliveryEvents',
      'packages/mail/src/sns-signature.ts#snsTopicRegion',
      'packages/mail/src/sns-signature.ts#isPinnedCertificateUrl',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      settle(() => parseDeliveryJson('ses', text));
      settle(() => sesDeliveryEvents(text, 'a'));
      snsTopicRegion(text);
      isPinnedCertificateUrl(text, 'eu-west-1');
    },
    starts: ['arn:aws:sns:eu', 'https://sns.', '{"notificationType":"'],
    pumps: ['-a', ...JSON_PUMPS],
  },
  {
    name: "The keys of a browser's push subscription",
    reads: ['packages/pwa/src/push-bytes.ts#tryDecodeBase64Url'],
    limit: BODY_LIMIT,
    run: tryDecodeBase64Url,
    pumps: ['-_', '=', 'aaaa'],
  },
  {
    name: 'A CSV being imported',
    reads: [
      'packages/jobs/src/import-format.ts#parseCsvRecord',
      'packages/jobs/src/import-format.ts#splitRecords',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      parseCsvRecord(text);
      const window = { subject: 'a', format: 'csv' as const, offset: 0, line: 1, final: true };
      const bounds = { maxRecordBytes: BODY_LIMIT, maxRecords: 1000 };
      splitRecords({ ...window, ...bounds, bytes: utf8(text) });
    },
    starts: ['"', 'a,"'],
    pumps: ['""', '","', 'a,', '"a",', '\n', ',\n'],
  },
  {
    name: 'What is typed into a search box',
    reads: [
      'packages/entity/src/search-index-memory.ts#searchWords',
      'packages/entity/src/like.ts#likeMatches',
    ],
    limit: 200, // `termMax`'s default, packages/query/src/search.ts
    run: (text) => {
      searchWords(text);
      likeMatches('a', `%${text}%`, 'ab'.repeat(500));
    },
    pumps: ['%a', '%_', '_', 'ab'],
  },
  {
    name: 'Links, slugs and dates in a schema, and text bound for jsonb',
    reads: ['packages/core/src/json-storable.ts#jsonbRefusal'],
    also: [
      'packages/schema/src/validators.ts',
      'packages/schema/src/iso-date.ts',
      'packages/schema/src/coerce.ts',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      link.safeParse({ url: text, slug: text, at: text });
      jsonbRefusal(text);
    },
    starts: ['http://', '2026-01-01T00:00:00.', 'a'],
    pumps: ['-a', 'a.', '\\\\', '\\u0000'],
  },
  {
    name: 'An amount, a duration, a schedule, an instant and a colour',
    reads: [
      'packages/money/src/parse-input.ts#parseAmount',
      'packages/time/src/duration.ts#parseDuration',
      'packages/time/src/cron-parse.ts#parseCron',
      'packages/time/src/instant.ts#fromIso',
      'packages/time/src/zones.ts#isValidTimeZone',
      'packages/core/src/image/color.ts#parseColor',
      'packages/ui/src/form/field-path.ts#parseFieldPath',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      settle(() => parseAmount(text, { currency: 'EUR', locale: 'en' }));
      settle(() => parseDuration(text));
      settle(() => parseCron(text));
      settle(() => fromIso(text));
      settle(() => isValidTimeZone(text));
      settle(() => parseColor(text));
      settle(() => parseFieldPath(text));
    },
    starts: ['1.', '(', 'P1D', '2026-01-01T00:00:00.', '#'],
    pumps: ['1,', '1,000', '* ', '1-2,', '*/2,', '[0]', '.a'],
  },
  {
    name: 'An answer from a server this one calls',
    reads: [
      'packages/core/src/client-wire.ts#problemOf',
      'packages/core/src/client-problem.ts#remoteTitleOf',
      'packages/core/src/client-retry-after.ts#retryAfterSecondsOf',
      'packages/core/src/outbound-errors.ts#transportText',
      'packages/core/src/url-userinfo.ts#redactUrlPassword',
      'packages/core/src/wire-dates.ts#reviveWireDates',
      'packages/render/src/navigation-dom.ts#dispositionName',
      'packages/render/src/navigation-dom.ts#isAttachment',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      problemOf(text);
      remoteTitleOf(text);
      retryAfterSecondsOf(text, text);
      transportText(new Error(text)); // An input: the text a peer's failure carries.
      redactUrlPassword(text);
      settle(() => reviveWireDates({ a: 1 }, encodeURIComponent(text)));
      dispositionName(text);
      isAttachment(text);
    },
    starts: ['http://', 'filename="', "filename*=utf-8''", 'attachment; filename=', '['],
    pumps: ['//', '//a:b@', 'filename=', 'filename* =', "''", '?a', ...JSON_PUMPS],
  },
  {
    name: 'A job cursor, an asset URL, a form answer and a download name',
    reads: [
      'packages/jobs/src/introspection.ts#parseJobCursor',
      'packages/render/src/site-assets.ts#parseHashedAssetUrl',
      'packages/action/src/action-answer.ts#parseActionAnswer',
      'packages/action/src/native-download.ts#safeDownloadName',
    ],
    limit: HEADER_LIMIT,
    run: (text) => {
      settle(() => parseJobCursor(text));
      parseHashedAssetUrl(text);
      settle(() => parseActionAnswer(text));
      safeDownloadName(text, 'text/csv');
    },
    starts: ['/assets/', '1:'],
    pumps: ['.01234567.', '.a', ...JSON_PUMPS],
  },
];
