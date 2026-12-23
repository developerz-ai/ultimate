// Readers of text this app stored, was configured with, or a page of its own carries back. A
// stranger's words sit inside most of it (a jsonb array, a cached row, a URL's query), and timing
// the rest costs less than arguing about whose text it is.

import { parseHashParams } from '../../packages/auth/src/password';
import { parseTag } from '../../packages/cache/src/tags';
import { decodeCacheValue } from '../../packages/cache/src/value-codec';
import { parseEnvKeys } from '../../packages/core/src/env-example';
import { parseSentryDsn } from '../../packages/core/src/error-reporter-sentry';
import { decodeImage } from '../../packages/core/src/image/png-pixels';
import {
  decodeBase64,
  parseMasterKey,
  parseSecretsEnvelope,
} from '../../packages/core/src/secrets';
import { parsePgTimestamp, parsePgTimestamptz } from '../../packages/db/src/pg-instant';
import { parsePosition } from '../../packages/db/src/replica-position';
import { parsePgArray } from '../../packages/entity/src/pg-array-literal';
import { parseLsn } from '../../packages/realtime/src/changefeed';
import { parseNatsUrl } from '../../packages/realtime/src/nats-client';
import { parsePgUrl } from '../../packages/realtime/src/pg-socket';
import { parseResync } from '../../packages/realtime/src/replication-resync';
import { parseChange } from '../../packages/realtime/src/replicator-envelope';
import { parseHandover } from '../../packages/realtime/src/replicator-handover';
import { parseTail } from '../../packages/realtime/src/replicator-tail';
import { decodeSegment } from '../../packages/render/src/decode-segment';
import { parseByteBudget } from '../../packages/render/src/islands';
import { parseModalRoutes } from '../../packages/render/src/navigation-modal-rules';
import { parseIsrEntry } from '../../packages/render/src/render-isr-store-codec';
import { parseKeyChord } from '../../packages/scraping/src/key-chord';
import { urlSecretValues } from '../../packages/scraping/src/url-secrets';
import { listUrl } from '../../packages/ui/src/list-url';
import { parseChannels } from '../../packages/ui/src/tokens/contrast';
import type { InputRow } from './input-growth-row';
import { BODY_LIMIT, HEADER_LIMIT, octets, settle } from './input-growth-row';

export const STORED_ROWS: readonly InputRow[] = [
  {
    name: 'A Postgres array, timestamp and position',
    reads: [
      'packages/entity/src/pg-array-literal.ts#parsePgArray',
      'packages/db/src/pg-instant.ts#parsePgTimestamptz',
      'packages/db/src/pg-instant.ts#parsePgTimestamp',
      'packages/db/src/replica-position.ts#parsePosition',
      'packages/realtime/src/changefeed.ts#parseLsn',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      settle(() => parsePgArray(text, String));
      settle(() => parsePgTimestamptz(text));
      settle(() => parsePgTimestamp(text));
      settle(() => parsePosition(text));
      settle(() => parseLsn(text));
    },
    starts: ['{', '{"', '2026-01-01 00:00:00.', '0/'],
    pumps: ['a,', '"a",', '\\"', '{', '{},', 'NULL,'],
  },
  {
    name: 'A cached value, a cached page and a password hash',
    reads: [
      'packages/cache/src/value-codec.ts#decodeCacheValue',
      'packages/cache/src/tags.ts#parseTag',
      'packages/render/src/render-isr-store-codec.ts#parseIsrEntry',
      'packages/auth/src/password.ts#parseHashParams',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      settle(() => decodeCacheValue(text));
      settle(() => decodeCacheValue(JSON.stringify({ [text]: text })));
      settle(() => parseTag(text));
      settle(() => parseIsrEntry(text, '/'));
      settle(() => parseHashParams(text));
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
