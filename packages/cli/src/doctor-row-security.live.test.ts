// `x doctor` on a `database.rowSecurity` app, against the test services: connected as the
// superuser `ultimate` it names the exemption; connected as a bound role it says nothing, unless
// that role may create where the migrator does; with the flag off it never connects. Skips unless
// `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs'; // why: Bun has no mkdtemp and no recursive remove.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { probeDatabaseName } from '@ultimat3/core';
import { type PostgresClient, postgresClient, raw } from '@ultimat3/db';
import {
  rowSecurityOffFindings,
  rowSecurityOffProbe,
  rowSecurityProbe,
} from './doctor-row-security';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
const ROLE = 'x_doctor_rls_probe';
const env = { ROLE: 'web' };
// A database of its own and a few hundred statements: a busy machine needs more than five seconds.
setDefaultTimeout(30_000);

async function app(rowSecurity: boolean): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'x-doctor-rls-'));
  await Bun.write(
    join(root, 'app.config.ts'),
    `export const config = { name: 'rls-app', database: { rowSecurity: ${String(rowSecurity)} } };\n`,
  );
  return root;
}

describe.skipIf(url === '')('live · x doctor · row security', () => {
  const roots: string[] = [];
  beforeAll(async () => {
    const admin = postgresClient({ url, role: 'migrate', profile: { max: 1 } });
    await admin.execute(raw(`drop role if exists ${ROLE}`));
    await admin.execute(
      raw(`create role ${ROLE} login password '${ROLE}' nosuperuser nobypassrls`),
    );
    await admin.close();
  });
  afterAll(async () => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    const admin = postgresClient({ url, role: 'migrate', profile: { max: 1 } });
    await admin.execute(raw(`drop role if exists ${ROLE}`));
    await admin.close();
  });

  test('the superuser is named; a bound role is not; off never asks', async () => {
    const on = await app(true);
    const off = await app(false);
    roots.push(on, off);
    const [finding] = await rowSecurityProbe(on, url, env);
    expect(finding?.code).toBe('X_DB_ROW_SECURITY_BYPASSED');
    const bound = new URL(url);
    bound.username = ROLE;
    bound.password = ROLE;
    expect(await rowSecurityProbe(on, bound.toString(), env)).toEqual([]);
    expect(await rowSecurityProbe(off, url, env)).toEqual([]);
  });

  test('a serving role that may create beside the tables is warned about, with the line that ends it', async () => {
    const root = await app(true);
    roots.push(root);
    const name = probeDatabaseName('x_doctor_open');
    const migrator = `${name}_owner`;
    const admin = postgresClient({ url, role: 'migrate', profile: { max: 1 } });
    const at = new URL(url);
    at.pathname = `/${name}`;
    let server: PostgresClient | undefined;
    try {
      await admin.execute(raw(`create database ${name}`));
      await admin.execute(raw(`create role ${migrator}`));
      server = postgresClient({ url: at.toString(), role: 'migrate', profile: { max: 1 } });
      for (const statement of [
        `create table posts (id int)`,
        `alter table posts enable row level security`,
        `alter table posts force row level security`,
        `alter table posts owner to ${migrator}`,
        // The table `x db migrate` makes first: who owns it is who migrates.
        `create table x_migrations (id text)`,
        `alter table x_migrations owner to ${migrator}`,
        `grant create on schema public to public`,
        // The right three times over: a revoke that leaves one of them changes nothing.
        ...['a', 'b'].flatMap((group) => [
          `create role ${name}_${group}`,
          `grant ${name}_${group} to ${ROLE}`,
          `grant create on schema public to ${name}_${group}`,
        ]),
      ]) {
        await server.execute(raw(statement));
      }
      const bound = new URL(at);
      bound.username = ROLE;
      bound.password = ROLE;
      const warned = async (as = bound.toString()) =>
        rowSecurityOffFindings(await rowSecurityOffProbe(root, as, env));

      const [open, ...more] = await warned();
      expect(more).toEqual([]);
      expect(open?.code).toBe('X_DB_ROW_SECURITY_BYPASSED');
      expect(open?.cause).toContain(`the serving role "${ROLE}" may create in schema "public"`);
      const line =
        /^psql "\$DATABASE_URL" -c '([^']+)' {3}# DATABASE_URL as pg_database_owner/.exec(
          open?.fix ?? '',
        )?.[1];
      expect(line).toBe(
        `grant create on schema public to ${migrator}; revoke create on schema public from public, ${name}_a, ${name}_b`,
      );
      // The superuser's exemption is the other finding, and the bigger one: never both.
      expect(await warned(at.toString())).toEqual([]);

      // Taken away, what the role put there before stays, and is named until it is settled.
      const serving = postgresClient({ url: bound.toString(), profile: { max: 1 } });
      await serving.execute(
        raw(
          `create function matches(a char, b char) returns boolean language sql as 'select true'`,
        ),
      );
      await serving.close();
      expect(await warned()).toHaveLength(2);
      for (const statement of line?.split('; ') ?? []) await server.execute(raw(statement));
      const [left] = await warned();
      expect(left?.cause).toContain('owns function public.matches(character,character)');
      expect(left?.fix).toStartWith(
        `psql "$DATABASE_URL" -c '\\sf public.matches(character,character)'   # shows each.`,
      );
      await server.execute(raw('drop function matches(char, char)'));
      expect(await warned()).toEqual([]);

      // What a group owns that the login is in, and that the migration would stop at.
      await server.execute(raw(`create function shared() returns int language sql as 'select 1'`));
      await server.execute(raw(`alter function shared() owner to ${name}_a`));
      expect(await warned()).toEqual([]);
      await server.execute(raw(`grant insert on posts to ${name}_a`));
      const [group] = await warned();
      expect(group?.cause).toContain(`"${name}_a" owns function public.shared()`);
      expect(group?.fix).toContain(`alter function public.shared() owner to "${migrator}"`);
      await server.execute(raw('drop function shared()'));

      // A schema of its path that holds no table under a policy: the migrator is known all the same.
      await server.execute(raw('create schema aside'));
      await server.execute(raw('grant create, usage on schema aside to public'));
      await server.execute(
        raw(`alter role ${ROLE} in database ${name} set search_path = aside, public`),
      );
      expect((await warned())[0]?.fix).toContain(
        `'grant create on schema aside to ${migrator}; revoke`,
      );
      // Another tool's table under a policy says nothing of who migrates.
      await server.execute(raw(`alter table posts owner to ${name}_a`));
      expect((await warned())[0]?.fix).toContain(`to ${migrator}; revoke`);
      // A schema of the migrator's path alone: where its functions and operators are looked up too.
      await server.execute(raw('create schema "Fir\'st"'));
      await server.execute(raw('grant create, usage on schema "Fir\'st" to public'));
      const path = `set search_path = "$user", "Fir'st", public`;
      for (const [set, reset] of [
        [
          `alter role ${migrator} in database ${name} ${path}`,
          `alter role ${migrator} in database ${name} reset all`,
        ],
        [`alter role ${migrator} ${path}`, `alter role ${migrator} reset all`],
        [`alter database ${name} ${path}`, `alter database ${name} reset all`],
        // Set in its URL, where nothing in the database says so: the ledger is in the first of it.
        [
          'alter table x_migrations set schema "Fir\'st"',
          'alter table "Fir\'st".x_migrations set schema public',
        ],
      ] as const) {
        await server.execute(raw(set));
        expect((await warned()).map((each) => /schema "([^"]+)"/.exec(each.cause)?.[1])).toEqual([
          "Fir'st",
          'aside',
        ]);
        // What the role owns there is the migration's to stop at, so it is named here first.
        await server.execute(raw(`create type "Fir'st".mood as enum ('a')`));
        await server.execute(raw(`alter type "Fir'st".mood owner to ${ROLE}`));
        expect((await warned()).at(-1)?.cause).toContain(`owns type "Fir'st".mood`);
        await server.execute(raw(`drop type "Fir'st".mood`));
        await server.execute(raw(reset));
        expect(await warned()).toHaveLength(1);
      }
      // Nothing set at all, and the ledger in a schema of the migrator's own name: `public` is next.
      const ownSchema = [
        `create schema ${migrator} authorization ${migrator}`,
        `alter table x_migrations set schema ${migrator}`,
        'grant create on schema public to public',
        `alter role ${ROLE} in database ${name} set search_path = aside`,
      ];
      for (const statement of ownSchema) await server.execute(raw(statement));
      expect((await warned()).map((each) => /schema "([^"]+)"/.exec(each.cause)?.[1])).toEqual([
        'aside',
        'public',
      ]);
      for (const statement of [
        `alter role ${ROLE} in database ${name} set search_path = aside, public`,
        'revoke create on schema public from public',
        `alter table ${migrator}.x_migrations set schema public`,
        `drop schema ${migrator}`,
      ]) {
        await server.execute(raw(statement));
      }
      // Its CREATE there needs no USAGE, and what it makes is found by whoever may use the schema.
      await server.execute(raw('create schema "A""way"'));
      await server.execute(raw('grant create on schema "A""way" to public'));
      await server.execute(
        raw(`alter role ${migrator} in database ${name} set search_path = public, "A""way"`),
      );
      // The migration may not use it either, so nothing of it is looked up there.
      expect(await warned()).toHaveLength(1);
      await server.execute(raw(`grant usage on schema "A""way" to ${migrator}`));
      const [away, beside, ...none] = await warned();
      expect(none).toEqual([]);
      expect(beside?.cause).toContain('schema "aside"');
      expect(away?.fix).toContain('revoke create on schema "A""way" from public');
      // Nor does the role need it for what it made there to be named.
      await server.execute(raw(`create type "A""way".mood as enum ('a')`));
      await server.execute(raw(`alter type "A""way".mood owner to ${ROLE}`));
      expect((await warned()).at(-1)?.cause).toContain('owns type "A""way".mood');
      await server.execute(raw('drop type "A""way".mood'));
      // A schema of its own, which nobody granted anything on: no revoke would end that.
      await server.execute(raw('revoke create on schema "A""way" from public'));
      await server.execute(raw(`alter schema "A""way" owner to ${ROLE}`));
      await server.execute(raw(`update pg_namespace set nspacl = null where nspname = 'A"way'`));
      const owned = (await warned()).at(-1);
      expect(owned?.cause).toContain(`the serving role "${ROLE}" owns schema "A""way"`);
      expect(owned?.fix).toContain(
        `psql "$DATABASE_URL" -c 'alter schema "A""way" owner to "${migrator}"'`,
      );
      await server.execute(raw(`alter schema "A""way" owner to ${migrator}`));
      await server.execute(raw(`alter role ${migrator} in database ${name} reset all`));
      expect(await warned()).toHaveLength(1);
      // A group whose rights it has only after `set role`: it may create there all the same.
      await server.execute(raw(`grant create on schema public to ${name}_a`));
      await server.execute(raw(`grant ${name}_a to ${ROLE} with inherit false, set true`));
      expect((await warned()).map((each) => each.fix)).toEqual([
        expect.stringContaining('revoke create on schema aside from public'),
        expect.stringContaining(`revoke create on schema public from ${name}_a'`),
      ]);
      await server.execute(raw(`revoke create on schema public from ${name}_a`));
      // To hand the migrator's role on, and not to act as it, is no membership to end.
      await server.execute(
        raw(`grant ${migrator} to ${name}_b with admin true, inherit false, set false`),
      );
      expect(await warned()).toHaveLength(1);
      // In the migrator's own role: its right to create is not the one to take back.
      await server.execute(raw(`grant ${migrator} to ${name}_b with inherit true, set true`));
      await server.execute(raw(`grant create on schema aside to ${migrator}`));
      const [member, schema] = await warned();
      expect(member?.cause).toContain(`is a member of ${migrator}`);
      expect(member?.fix).toStartWith(
        `psql "$DATABASE_URL" -c 'revoke ${migrator} from ${name}_b'   # `,
      );
      expect(schema?.fix).toContain("revoke create on schema aside from public'   # ");
      await server.execute(raw(`revoke ${migrator} from ${name}_b`));
      expect(await warned()).toHaveLength(1);
      // Another tool's table under a policy names nobody to give a found object to either.
      await server.execute(raw(`create function mine() returns int language sql as 'select 1'`));
      await server.execute(raw(`alter function mine() owner to ${ROLE}`));
      expect((await warned()).at(-1)?.fix).toContain(
        `function public.mine() owner to "${migrator}"`,
      );
      await server.execute(raw('drop function mine()'));
      // A right it handed on: the line takes it from the role and from whoever has it through that
      // alone, names those, and leaves it to everybody else.
      const [near, far, alone] = [`${name}_c`, `${name}_d`, `${name}_e`];
      for (const role of [near, far, alone]) await server.execute(raw(`create role ${role}`));
      const cast = { serving: ROLE, group: `${name}_a`, migrator, near, far, alone };
      const labels = (names: readonly string[]): readonly string[] =>
        Object.entries(cast).flatMap(([label, role]) => (names.includes(role) ? [label] : []));
      const mayCreate = async (): Promise<readonly string[]> =>
        labels(
          (
            (await server?.query<{ role: string }>(
              raw(
                `select r as role from unnest(array['${Object.values(cast).join("','")}']) r where has_schema_privilege(r, 'public', 'CREATE')`,
              ),
            )) ?? []
          ).map(({ role }) => role),
        );
      const settle = async (fix: string): Promise<readonly string[]> => {
        const line = /^psql "\$DATABASE_URL" -c '([^']+)'/.exec(fix)?.[1] ?? '';
        for (const statement of line.split('; ')) await server?.execute(raw(statement));
        return labels(/cascade takes it from (.*?) too/.exec(fix)?.[1]?.split(', ') ?? []);
      };
      const create = 'grant create on schema public to';
      const by = (role: string, statement: string) => [`set role ${role}`, statement, 'reset role'];
      for (const [own, to, lost, kept] of [
        // The migrator has it from there alone, and the same line gives it one of its own first.
        [
          [`revoke create on schema public from ${migrator}`],
          [alone, migrator],
          ['near', 'far', 'alone'],
          ['migrator'],
        ],
        // One of them has it from the owner too, and so whom it gave it to keeps it.
        [[`${create} ${near} with grant option`], [alone], ['alone'], ['migrator', 'near', 'far']],
        // Nobody loses it then, and the revoke needs its cascade all the same.
        [[], [], [], ['migrator', 'near', 'far']],
        // That one gives it back to the serving role: the owner's revoke does not take that grant.
        [
          by(near, `${create} ${ROLE} with grant option`),
          [alone],
          ['alone'],
          ['migrator', 'near', 'far'],
        ],
        // The same, and the owner took its own from that one since: the two hold it by each other.
        [
          [
            ...by(near, `${create} ${ROLE} with grant option`),
            `revoke create on schema public from ${near} cascade`,
          ],
          [alone],
          ['near', 'far', 'alone'],
          ['migrator'],
        ],
      ] as const) {
        const handing = postgresClient({ url: bound.toString(), profile: { max: 1 } });
        await server.execute(raw(`${create} ${ROLE} with grant option`));
        await handing.execute(raw(`${create} ${near} with grant option`));
        for (const role of to) await handing.execute(raw(`${create} ${role}`));
        await handing.close();
        for (const statement of [...by(near, `${create} ${far}`), ...own]) {
          await server.execute(raw(statement));
        }
        expect(await mayCreate()).toEqual(['serving', ...labels([migrator, near, far, ...to])]);
        expect(await settle((await warned()).at(-1)?.fix ?? '')).toEqual(lost);
        expect(await mayCreate()).toEqual(kept);
        expect(await warned()).toHaveLength(1);
      }

      // Forty schemas whose rights went from hand to hand at random, with revokes in between: after
      // the lines nobody serves by any, and who lost the right is who was named.
      const homes = Array.from({ length: 40 }, (_, at) => `g${at}`);
      let seed = 2074;
      const pick = <T>(from: readonly T[]): T => {
        seed = (seed * 48271) % 2147483647;
        return from[seed % from.length] ?? expect.unreachable('nothing to pick from');
      };
      for (const home of homes) {
        const steps = Array.from({ length: 16 }, () => {
          const [giver, taker] = [
            pick(['none', ...Object.values(cast)]),
            pick(Object.values(cast)),
          ];
          const step = pick([
            `grant create on schema ${home} to ${taker} with grant option`,
            `grant create on schema ${home} to ${taker} with grant option`,
            `grant create on schema ${home} to ${pick([taker, 'public'])}`,
            `revoke create on schema ${home} from ${taker} cascade`,
          ]);
          return `begin set role ${giver}; ${step}; reset role; exception when others then null; end;`;
        });
        await server.execute(raw(`create schema ${home}`));
        await server.execute(raw(`grant usage on schema ${home} to ${ROLE}`));
        await server.execute(raw(`do $$ begin ${steps.join(' ')} end $$`));
      }
      const over = `alter role ${ROLE} in database ${name} set search_path = `;
      await server.execute(raw(`${over}${homes.join(', ')}`));
      const holding = async (home: string): Promise<readonly string[]> =>
        (
          (await server?.query<{ role: string }>(
            raw(
              `select coalesce(r.rolname::text, 'public') as role from pg_namespace n cross join lateral aclexplode(n.nspacl) a left join pg_roles r on r.oid = a.grantee where n.nspname = '${home}' and a.privilege_type = 'CREATE' and a.grantee <> n.nspowner`,
            ),
          )) ?? []
        ).map(({ role }) => role);
      let handedBack = 0;
      for (const { cause, fix: line } of await warned()) {
        const home = /schema "(g\d+)"/.exec(cause)?.[1] ?? expect.unreachable(cause);
        const before = labels(await holding(home));
        const said = await settle(line);
        const after = await holding(home);
        const kept = labels(after);
        const lost = before.filter((each) => !kept.includes(each));
        if (line.includes('set role')) handedBack += 1;
        expect([home, after.includes('public'), kept.includes('migrator')]).toEqual([
          home,
          false,
          true,
        ]);
        expect([home, ...kept]).not.toContain('serving');
        expect([home, ...kept]).not.toContain('group');
        expect([home, line, ...said]).toEqual([
          home,
          line,
          ...lost.filter((each) => each !== 'serving' && each !== 'group'),
        ]);
      }
      expect(handedBack).toBeGreaterThan(5);
      expect(await warned()).toEqual([]);
      await server.execute(raw(`${over}aside, public`));
      // And where nothing says who it is, the command names nobody it cannot know.
      await server.execute(raw('drop table x_migrations'));
      const fix = (await warned())[0]?.fix ?? '';
      expect(fix).toStartWith(
        `psql "$DATABASE_URL" -c 'revoke create on schema aside from public'   # `,
      );
      expect(fix).toContain('grant create on schema aside to that role first');
    } finally {
      await server?.close();
      await admin.execute(raw(`drop database if exists ${name} with (force)`));
      await admin.execute(
        raw(
          `drop role if exists ${migrator}, ${name}_a, ${name}_b, ${name}_c, ${name}_d, ${name}_e`,
        ),
      );
      await admin.close();
    }
  });
});
