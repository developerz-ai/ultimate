// Single responsibility: `PostgresAuthAdapter`'s `ApiKeyStore` members, as SQL over `x_api_keys`
// (`tables.ts`). Split out of `builtin-adapter.ts`, which delegates one line per member, as
// `passkey-postgres.ts` is.

import { pageOf } from '@ultimat3/core';
import { type DbClient, keyset, raw, sql } from '@ultimat3/db';
import type { ApiKeyStore } from './adapter';
import { apiKeyCursorScope } from './api-key-listing';
import { type Row, toApiKey, toApiKeyListing } from './builtin-adapter-rows';
import { apiKeyName } from './display-name';

/** The members, over a client resolved per call: the adapter's ambient `db()` rule. */
export function postgresApiKeyStore(client: () => DbClient): Required<ApiKeyStore> {
  return {
    async putApiKey(record) {
      const { name: given, ...rest } = record;
      const name = apiKeyName(given);
      await client().execute(sql`
        insert into x_api_keys (id, prefix, key_hash, user_id, org_id, scopes, expires_at, created_at,
                                name)
        values (${record.id}, ${record.prefix}, ${record.keyHash}, ${record.userId},
                ${record.orgId}, ${[...record.scopes]}, ${record.expiresAt}, ${record.createdAt},
                ${name})`);
      return name === null ? rest : { ...rest, name };
    },
    async findApiKeyById(id) {
      const row = await client().one<Row>(sql`select * from x_api_keys where id = ${id}`);
      return row === null ? null : toApiKey(row);
    },
    async listApiKeys(ownerId) {
      const rows = await client().query<Row>(sql`
        select * from x_api_keys where user_id = ${ownerId} or org_id = ${ownerId}
        order by created_at desc, id desc`);
      return rows.map(toApiKey);
    },
    async listApiKeysByOrg(orgId, page) {
      const keys = keyset({
        scope: apiKeyCursorScope(orgId),
        keys: [
          { column: raw('created_at'), kind: 'timestamptz', direction: 'desc' },
          { column: raw('id collate "C"'), kind: 'text', direction: 'desc' },
        ],
        ...page,
      });
      // Column by column: the hash is never read for a list.
      const rows = await client().query<Row>(sql`
        select id, prefix, user_id, org_id, scopes, last_used_at, expires_at, revoked_at, created_at,
               name, ${keys.select}
        from x_api_keys where org_id = ${orgId} and ${keys.where}
        order by ${keys.orderBy} limit ${keys.limit}`);
      const found = keys.page(rows);
      return pageOf(found.rows.map(toApiKeyListing), found.nextCursor);
    },
    async touchApiKey(id, at) {
      await client().execute(sql`update x_api_keys set last_used_at = ${at} where id = ${id}`);
    },
    async revokeApiKey(id, at) {
      const changed = await client().execute(
        sql`update x_api_keys set revoked_at = ${at} where id = ${id} and revoked_at is null`,
      );
      return changed > 0;
    },
    async deleteEndedApiKeys(before, limit) {
      // `skip locked`: a key somebody is revoking or touching is the next pass's. Reads the table, as
      // no index leads with either instant: a sweep of once a day is not worth two on every insert.
      return client().execute(sql`
        delete from x_api_keys where id = any(array(
          select id from x_api_keys where revoked_at < ${before} or expires_at < ${before}
          limit ${limit} for update skip locked))`);
    },
  };
}
