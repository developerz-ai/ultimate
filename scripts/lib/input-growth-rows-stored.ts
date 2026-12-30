// Readers of text this app stored, was configured with, or a page of its own carries back. A
// stranger's words sit inside most of it (a jsonb array, a cached row, a URL's query), and timing
// the rest costs less than arguing about whose text it is.

import { parseHashParams } from '../../packages/auth/src/password';
import { parseTag } from '../../packages/cache/src/tags';
import { decodeCacheValue } from '../../packages/cache/src/value-codec';
import { parseEnvKeys } from '../../packages/core/src/env-example';
import { parseValue } from '../../packages/core/src/env-value';
import { parseSentryDsn } from '../../packages/core/src/error-reporter-sentry';
import { decodeImage } from '../../packages/core/src/image/png-pixels';
import {
  decodeBase64,
  parseMasterKey,
  parseSecretsEnvelope,
} from '../../packages/core/src/secrets';
import { parsePgTimestamp, parsePgTimestamptz } from '../../packages/db/src/pg-instant';
import { parsePosition } from '../../packages/db/src/replica-position';
import { unescapedName } from '../../packages/db/src/sql-tokens';
import { decodeAggregate } from '../../packages/entity/src/aggregate-decode';
import { parsePgArray } from '../../packages/entity/src/pg-array-literal';
import { decodeSettleResult } from '../../packages/jobs/src/settle-result';
import { parseLsn } from '../../packages/realtime/src/changefeed';
import { parseNatsUrl } from '../../packages/realtime/src/nats-client';
import { parsePgUrl } from '../../packages/realtime/src/pg-socket';
import { decodeValue } from '../../packages/realtime/src/pg-values';
import { parseResync } from '../../packages/realtime/src/replication-resync';
import { parseChange } from '../../packages/realtime/src/replicator-envelope';
import { parseHandover } from '../../packages/realtime/src/replicator-handover';
import { parseTail } from '../../packages/realtime/src/replicator-tail';
import { decodeSegment } from '../../packages/render/src/decode-segment';
import { parseByteBudget } from '../../packages/render/src/islands';
import { parseModalRoutes } from '../../packages/render/src/navigation-modal-rules';
import { parseIsrEntry } from '../../packages/render/src/render-isr-store-codec';
import { jsonSchema, parse } from '../../packages/schema/src/index';
import { parseKeyChord } from '../../packages/scraping/src/key-chord';
import { urlSecretValues } from '../../packages/scraping/src/url-secrets';
import { listUrl } from '../../packages/ui/src/list-url';
import { parseChannels } from '../../packages/ui/src/tokens/contrast';
import type { InputRow } from './input-growth-row';
import { BODY_LIMIT, HEADER_LIMIT, octets, settle } from './input-growth-row';

/** int8, float8, jsonb, timestamptz and bytea; then an array of text, of timestamptz and of jsonb. */
const DECODED_OIDS = [20, 701, 3802, 1184, 17, 1009, 1185, 3807] as const;
const anyJson = jsonSchema();
/** Parsed here first, by the reader's own steps: it logs a line for each text it refuses. */
function jobResult(stored: string): void {
  parse(anyJson, JSON.parse(stored));
  decodeSettleResult('a', anyJson, stored);
}

export const STORED_ROWS: readonly InputRow[] = [
  {
    name: "A quoted name with escapes, in a migration's own SQL",
    reads: ['packages/db/src/sql-tokens.ts#unescapedName'],
    limit: BODY_LIMIT,
    run: (text) => {
      unescapedName(text, text, 0);
    },
    starts: ['uescape ', "uescape '!'"],
    pumps: ['\\0061', '\\\\', '/* */', '--\n', '/*'],
  },
  {
    name: 'A Postgres array, timestamp and position',
    reads: [
      'packages/entity/src/pg-array-literal.ts#parsePgArray',
      'packages/db/src/pg-instant.ts#parsePgTimestamptz',
      'packages/db/src/pg-instant.ts#parsePgTimestamp',
      'packages/db/src/replica-position.ts#parsePosition',
      'packages/realtime/src/changefeed.ts#parseLsn',
      'packages/realtime/src/pg-values.ts#decodeValue',
      'packages/entity/src/aggregate-decode.ts#decodeAggregate',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      settle(() => parsePgArray(text, String));
      settle(() => parsePgTimestamptz(text));
      settle(() => parsePgTimestamp(text));
      settle(() => parsePosition(text));
      settle(() => parseLsn(text));
      for (const oid of DECODED_OIDS) settle(() => decodeValue(oid, text));
      for (const kind of ['timestamptz', 'integer', 'text'] as const) {
        decodeAggregate('min', kind, text);
      }
    },
    starts: ['{', '{"', '2026-01-01 00:00:00.', '0/', '\\x'],
    pumps: ['a,', '"a",', '\\"', '{', '{},', 'NULL,', '00'],
  },
  {
    name: 'A cached value, a cached page, a job result and a password hash',
    reads: [
      'packages/cache/src/value-codec.ts#decodeCacheValue',
      'packages/cache/src/tags.ts#parseTag',
      'packages/render/src/render-isr-store-codec.ts#parseIsrEntry',
      'packages/auth/src/password.ts#parseHashParams',
      'packages/jobs/src/settle-result.ts#decodeSettleResult',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      settle(() => decodeCacheValue(text));
      settle(() => decodeCacheValue(JSON.stringify({ [text]: text })));
      settle(() => parseTag(text));
      settle(() => parseIsrEntry(text, '/'));
      settle(() => parseHashParams(text));
      settle(() => jobResult(text));
      settle(() => jobResult(JSON.stringify({ [text]: [text] })));
    },
    starts: ['{"$date":"', '$argon2id$v=1$m=1'],
    pumps: ['$', '"$x":1,', '{"$x":', '[', 'a:'],
  },
  {
    name: "One node's frame to another",
    reads: [
      'packages/realtime/src/replicator-envelope.ts#parseChange',
      'packages/realtime/src/replication-resync.ts#parseResync',
      'packages/realtime/src/replicator-handover.ts#parseHandover',
      'packages/realtime/src/replicator-tail.ts#parseTail',
    ],
    limit: BODY_LIMIT,
    run: (text) => [parseChange(text), parseResync(text), parseHandover(text), parseTail(text)],
    pumps: ['"a":1,', '{"a":', '['],
  },
  {
    name: 'A list URL, a page segment and a modal table',
    reads: [
      'packages/ui/src/list-url.ts#listUrl',
      'packages/render/src/decode-segment.ts#decodeSegment',
      'packages/render/src/navigation-modal-rules.ts#parseModalRoutes',
      'packages/scraping/src/url-secrets.ts#urlSecretValues',
    ],
    limit: HEADER_LIMIT,
    run: (text) => {
      const list = listUrl(`/?${text}`, { sorts: ['a'] });
      list.href({ q: text });
      settle(() => decodeSegment(text));
      settle(() => parseModalRoutes(text));
      settle(() => urlSecretValues(`http://a/${text}?${text}`));
    },
    starts: ['limit=', 'q='],
    pumps: ['a=b&', 'a.after=b&', '%', '%41', 'token=a&', 'a-', '/a'],
  },
  {
    name: 'What the operator configured',
    reads: [
      'packages/core/src/env-example.ts#parseEnvKeys',
      'packages/core/src/env-value.ts#parseValue',
      'packages/core/src/error-reporter-sentry.ts#parseSentryDsn',
      'packages/core/src/secrets.ts#decodeBase64',
      'packages/core/src/secrets.ts#parseMasterKey',
      'packages/core/src/secrets.ts#parseSecretsEnvelope',
      'packages/realtime/src/nats-client.ts#parseNatsUrl',
      'packages/realtime/src/pg-socket.ts#parsePgUrl',
      'packages/render/src/islands.ts#parseByteBudget',
      'packages/scraping/src/key-chord.ts#parseKeyChord',
      'packages/ui/src/tokens/contrast.ts#parseChannels',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      settle(() => parseEnvKeys(text));
      for (const type of ['boolean', 'integer', 'number', 'port', 'string', 'url'] as const) {
        settle(() => parseValue({ type }, text));
      }
      settle(() => parseSentryDsn(text));
      settle(() => decodeBase64(text));
      settle(() => parseMasterKey(text, '.secrets.key'));
      settle(() => parseSecretsEnvelope(text, '.secrets'));
      settle(() => parseNatsUrl(text));
      settle(() => parsePgUrl(text));
      settle(() => parseByteBudget(text));
      settle(() => parseKeyChord(text));
      settle(() => parseChannels(text));
    },
    starts: ['export ', 'https://a@', 'postgres://', '1.'],
    pumps: ['A=b\n', 'export ', 'Ctrl+', 'aaaa'],
  },
  {
    name: 'PNG pixels',
    reads: ['packages/core/src/image/png-pixels.ts#decodeImage'],
    limit: BODY_LIMIT,
    run: (text) => decodeImage(octets(text)),
    // A 1x1 RGBA header, so the walk over the chunks is reached.
    starts: ['\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89'],
    pumps: ['\0\0\0\0IDAT\0\0\0\0', '\0\0\0\0tEXt\0\0\0\0', '\0'],
  },
];
