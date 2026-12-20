// isFrameworkHandle over real parsed source: `db` imported from an app's db package and a
// transaction callback's `tx` are handles; a typed parameter, a local, a shadowing binding, a type
// import and an undeclared name are not.

import { describe, expect, test } from 'bun:test';
import { type AstNode, identifier, parseSource, walk } from './filtered-write-chain-ast';
import { isFrameworkHandle } from './table-handle';

/** The verdict on the LAST `db`/`tx` identifier used as a member object in `source`. */
async function verdict(source: string): Promise<boolean> {
  const ast = await parseSource(source, 'repo.ts');
  if (ast === undefined) return expect.unreachable('the fixture parses');
  const parents = new Map<AstNode, AstNode>();
  let use: AstNode | undefined;
  walk(ast, ({ node, parent, key }) => {
    if (parent !== undefined) parents.set(node, parent);
    const name = identifier(node);
    if (key === 'object' && (name === 'db' || name === 'tx')) use = node;
  });
  if (use === undefined) return expect.unreachable('the fixture uses db or tx');
  return isFrameworkHandle(use, parents);
}

describe('unit · codemods, a db/tx receiver resolved to its binding', () => {
  const cases: readonly [string, string, boolean][] = [
    ['imported from the app db package', "import { db } from '@shop/db';\nf(db.posts);", true],
    ['a db package subpath', "import { db } from '@shop/db/testing';\nf(db.posts);", true],
    [
      'a transaction callback',
      "import { db } from '@shop/db';\ndb.transaction(async (tx) => tx.posts.all());",
      true,
    ],
    [
      'a lockKeys callback',
      "import { db } from '@shop/db';\ndb.posts.lockKeys([k], async (tx) => tx.posts.all());",
      true,
    ],
    ['a typed parameter of its own', 'export const f = (db: SearchDb) => db.posts.all();', false],
    ['undeclared', 'export const f = () => db.posts.all();', false],
    ['imported from elsewhere', "import { db } from './search';\nf(db.posts);", false],
    ['a type-only import', "import type { db } from '@shop/db';\nf(db.posts);", false],
    ['a default import', "import db from '@shop/db';\nf(db.posts);", false],
    [
      'shadowed by a local',
      "import { db } from '@shop/db';\nfunction g() { const db = search(); return db.posts; }",
      false,
    ],
    [
      'shadowed by a parameter',
      "import { db } from '@shop/db';\nconst g = ({ db }: Ctx) => db.posts;",
      false,
    ],
    ['a tx of its own', 'export function f(tx: Tx) { return tx.posts.all(); }', false],
    ['a catch binding', "import { db } from '@shop/db';\ntry {} catch (db) { db.posts; }", false],
    [
      'another export renamed to db',
      "import { search as db } from '@shop/db';\nf(db.posts);",
      false,
    ],
    [
      'a transaction on a client of its own',
      "import { search } from './search';\nsearch.transaction((tx) => tx.posts.all());",
      false,
    ],
    [
      'a lockKeys on a client of its own',
      "import { search } from './search';\nsearch.posts.lockKeys([k], (tx) => tx.posts.all());",
      false,
    ],
    [
      'the tx in a non-callback position',
      "import { db } from '@shop/db';\ndb.posts.lockKeys((tx) => tx.posts.all(), after);",
      false,
    ],
    [
      'shadowed in a switch case',
      "import { db } from '@shop/db';\nswitch (k) {\n  case 1:\n    const db = search;\n    db.posts;\n}",
      false,
    ],
  ];
  for (const [label, source, handle] of cases) {
    test(`${label}: ${handle ? 'a handle' : 'not one'}`, async () => {
      expect(await verdict(source)).toBe(handle);
    });
  }
});
