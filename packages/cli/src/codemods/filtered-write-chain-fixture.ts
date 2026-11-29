// The app's db workspace the filtered-write-chain tests resolve a `db` import through: an entry that
// re-exports the `database(…)` handle its client module declares.

export const DB_PACKAGE = {
  'packages/db/package.json': JSON.stringify({
    name: '@app/db',
    exports: { '.': './src/index.ts' },
  }),
  'packages/db/src/index.ts': "export { db } from './client';\n",
  'packages/db/src/client.ts': [
    "import { type Driver, database } from '@ultimat3/entity';",
    'export const db = database(entities, { driver });',
    '',
  ].join('\n'),
};
