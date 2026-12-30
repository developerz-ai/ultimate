// Two runs of one app on one server number their workers alike, and an acquire drops what has its
// worker's name: the second run took the first one's database from under its tests.

import { expect } from 'bun:test';
import { databaseNameFor } from './template-db';
import { urlFor } from './template-db-connect';
import { ownSql } from './template-db-owner';
import { acquire, adminUrl, CURRENT, live, onServer } from './template-db-server-fixture';
import { liveTest } from './test-types';

liveTest(
  'a second run gets another database, and the first name again once that run is gone',
  () =>
    onServer(async (server) => {
      const [template] = server.family(CURRENT) as [string];
      const name = server.own(databaseNameFor(template, 1));
      server.own(`${name}_2`);
      // The first run: this process makes the clone, and another one that lives is named its owner.
      const other = Bun.spawn(['sleep', '60']);
      const first = await acquire(template);
      await server.sql.unsafe(ownSql(name, other.pid));
      const session = new Bun.SQL(urlFor(adminUrl, name), { max: 1 });
      try {
        await session`insert into migrated values (7)`;
        const second = await acquire(template);
        expect([first.database, second.database]).toEqual([name, `${name}_2`]);
        // On the session open all along: a drop would have ended it.
        expect([...(await session`select id from migrated`)]).toEqual([{ id: 7 }]);
        await second.drop();
        expect(await server.has(name)).toBe(true);
      } finally {
        await session.close();
        other.kill();
        await other.exited;
      }
      expect((await acquire(template)).database).toBe(name);
    }),
  live,
);
