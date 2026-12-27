// Single responsibility: what was granted on a view by hand, kept over the `drop view` that takes it.
// No snapshot records a grant and none is asked of the author: the migration reads them off the
// catalog of the database it runs on, before the first drop, and gives them again after the last create.

import { literal } from './sql';

/** The label of both blocks below: what says, in a migration's text, that it is one of them. */
export const VIEW_GRANTS = 'ultimate_view_grants';
/** Where the first block leaves them, with the transaction that read them under no name at all. */
const KEPT = 'ultimate.view_grants';

/** The names as one literal. `$` is escaped: a view may be named `a$grants$`, which ends the quote. */
const namesOf = (views: readonly string[]): string =>
  `select jsonb_array_elements_text(${literal(JSON.stringify(views).replaceAll('$', '\\u0024')).text}::jsonb)`;

/** The options a view has and a materialized one has not: what stores rows has settings for that. */
const OF_A_VIEW = `('security_barrier', 'security_invoker', 'check_option')`;

/**
 * A view that is to be a materialized one, `security_invoker` set: each reader sees what that reader
 * may, and would see what the owner may. Only a person can say that this is meant.
 */
const readsAsItsReader = (materializing: readonly string[]): string =>
  materializing.length === 0
    ? ''
    : `    if held.kind = 'v' and held.name in (${namesOf(materializing)})
      and exists (select from pg_options_to_table(held.options) o where o.option_name = 'security_invoker' and o.option_value::boolean) then
      raise exception 'view % reads with the rights of whoever reads it (security_invoker), and a materialized view shows every reader what its owner may read. If that is meant, first: %',
        held.name, format('alter view %s set (security_invoker = false)', held.oid::regclass)
        using errcode = '0A000', hint = 'where it is not, leave it a view';
    end if;
`;

/** One block, on a path of its own (`partitionLockdownSql`'s reason), `views` as names of the schema. */
const block = (views: readonly string[], declare: string, body: string): string =>
  `do $grants$
<<"${VIEW_GRANTS}">>
declare
  path text := pg_catalog.current_setting('search_path');
  homes name[] := pg_catalog.current_schemas(false);
  pinned text := pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  ${declare}
begin
  for held in select distinct on (c.relname) c.oid, c.relname::text as name, c.relowner as owner, c.relkind as kind, c.reloptions as options
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = any (homes) and c.relkind in ('v', 'm')
    and c.relname in (${namesOf(views)})
    order by c.relname, array_position(homes, n.nspname) loop
${body}
  end loop;
  perform set_config('search_path', path, true);
end $grants$;`;

/**
 * Whose each view is, what is set on it, and every right on it and on its columns: whose, and whether it may be handed
 * on. A `grant` waits for no lock on a relation, so a revoke that changes nothing comes first: one
 * of another session then waits for this transaction and fails, where it would have been given to a
 * view that is dropped a moment later. So does a `revoke`, which would be undone: that holds until
 * this transaction ends, and `giveViewGrantsSql` gives nothing back in another one. PUBLIC can hold
 * no right to hand on, so none is ever lost to it. One on a column writes that column's row alone, and on a column that nobody was granted anything on
 * the same revoke writes nothing: there the owner is given a right, which it cannot have had yet, and
 * it is taken back. The first also writes out the owner's default rights, which the catalog
 * holds as a NULL that `aclexplode` reads as none. A right that somebody but the owner handed on ends the
 * migration: only that role can give it again. As the owner's it would stay when what it hangs on is
 * revoked. `materializing` are those of them that come back as materialized ones.
 */
export const keepViewGrantsSql = (
  views: readonly string[],
  materializing: readonly string[] = [],
): string =>
  block(
    views,
    `held record; given record; kept jsonb := set_config('${KEPT}', jsonb_build_object('', pg_current_xact_id()::text)::text, false);`,
    `${readsAsItsReader(materializing)}    execute format('revoke grant option for select on table %s from public', held.oid::regclass);
    for given in select t.attacl is null as bare, string_agg(quote_ident(t.attname), ', ') as parts
      from pg_attribute t where t.attrelid = held.oid and t.attnum > 0 group by 1 loop
      if given.bare then
        execute format('grant references (%s) on table %s to %I', given.parts, held.oid::regclass, pg_get_userbyid(held.owner));
        execute format('revoke references (%s) on table %s from %I', given.parts, held.oid::regclass, pg_get_userbyid(held.owner));
      else
        execute format('revoke grant option for references (%s) on table %s from public', given.parts, held.oid::regclass);
      end if;
    end loop;
    for given in select a.privilege_type as may, quote_ident(pg_get_userbyid(a.grantor)) as giver, ${who('a.grantee')}
      from (select c.relacl as acl from pg_class c where c.oid = held.oid
        union all select t.attacl from pg_attribute t where t.attrelid = held.oid and not t.attisdropped) l, aclexplode(l.acl) a
      where a.grantor <> held.owner loop
      raise exception 'on view %, % handed % on to %, and a rebuilt view cannot have that from %', held.name, given.giver, lower(given.may), given.who, given.giver
        using errcode = '0LP01', hint = format('as %s, revoke it from %s; run the migration again, and hand it on again after', given.giver, given.who);
    end loop;
    kept := kept || jsonb_build_object(held.name, jsonb_build_object('owner', held.owner::bigint, 'options', to_jsonb(held.options), 'rights', (select coalesce(jsonb_agg(g), '[]') from (
      select null::text as part, a.grantee::bigint as grantee, a.privilege_type as may, a.is_grantable as hands_on
        from pg_class c, aclexplode(c.relacl) a where c.oid = held.oid
      union all select t.attname::text, a.grantee::bigint, a.privilege_type, a.is_grantable
        from pg_attribute t, aclexplode(t.attacl) a where t.attrelid = held.oid and not t.attisdropped) g)));
    perform set_config('${KEPT}', kept::text, false);`,
  );

/** `public`, or a role as SQL spells it. */
const who = (grantee: string): string =>
  `case when ${grantee} = 0 then 'public' else quote_ident(pg_get_userbyid(${grantee})) end as who`;

/**
 * The view as it is now, with what was set on the old one: the `security_invoker` it was made with
 * goes unless the old one had it. One that has become the other kind gets what that kind has. Then it
 * is given back to its owner: it reads with that role's rights, and a migrator's would pass every
 * policy. A materialized one is empty till here (`showingNothing`, `generate-view.ts`) and is filled
 * now: a refresh runs as the owner. Then the same rights, and no other: what the schema's
 * default privileges gave the new one goes first, since a right taken from the old one by hand must
 * not come back. A view that was not there before keeps its defaults. A grant on a column the new one
 * does not have ends the migration: only a person knows whether another column took its place.
 */
export const giveViewGrantsSql = (views: readonly string[]): string =>
  block(
    views,
    `held record; given record; kept jsonb := nullif(current_setting('${KEPT}', true), '');`,
    `    if kept ->> '' is distinct from pg_current_xact_id()::text then
      raise exception 'what was granted on view % was not read in this transaction, so it may have been taken back since: %', held.name,
        coalesce((select string_agg(format('%s%s to %s', lower(g.may), ' (' || quote_ident(g.part) || ')', case when g.grantee = 0 then 'public' else pg_get_userbyid(g.grantee::oid) end), ', ')
          from jsonb_to_recordset(kept -> held.name -> 'rights') as g(part text, grantee bigint, may text)
          where g.grantee <> (kept -> held.name ->> 'owner')::bigint), 'nothing that is known here')
        using errcode = '25000', hint = 'run the whole script in one transaction, as x db migrate does; here, what is still meant is to be granted by hand';
    end if;
    continue when kept -> held.name is null;
    if held.kind = 'v' then
      execute format('alter view %s reset (security_invoker)', held.oid::regclass);
    end if;
    for given in select format('%I = %L', split_part(o, '=', 1), substr(o, strpos(o, '=') + 1)) as option
      from jsonb_array_elements_text(nullif(kept -> held.name -> 'options', 'null')) o
      where (split_part(o, '=', 1) in ${OF_A_VIEW}) = (held.kind = 'v') loop
      execute format('alter table %s set (%s)', held.oid::regclass, given.option);
    end loop;
    if held.owner::bigint <> (kept -> held.name ->> 'owner')::bigint then
      execute format('alter table %s owner to %I', held.oid::regclass, pg_get_userbyid((kept -> held.name ->> 'owner')::oid));
    end if;
    if held.kind = 'm' then
      execute format('refresh materialized view %s', held.oid::regclass);
    end if;
    for given in select distinct ${who('a.grantee')}
      from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a where c.oid = held.oid loop
      execute format('revoke all on table %s from %s', held.oid::regclass, given.who);
    end loop;
    for given in select g.part, g.may, g.hands_on, ${who('g.grantee::oid')}
      from jsonb_to_recordset(kept -> held.name -> 'rights') as g(part text, grantee bigint, may text, hands_on boolean) loop
      if given.part is not null and not exists (select from pg_attribute t
        where t.attrelid = held.oid and t.attname = given.part and not t.attisdropped) then
        raise exception 'view % has no column % any more, and % on it was granted to %', held.name, given.part, lower(given.may), given.who
          using errcode = '42703', hint = format('revoke %s (%I) on %s from %s; run the migration again, and grant what the new column needs', lower(given.may), given.part, held.oid::regclass, given.who);
      end if;
      execute format('grant %s%s on table %s to %s%s', given.may, ' (' || quote_ident(given.part) || ')', held.oid::regclass,
        given.who, case when given.hands_on then ' with grant option' end);
    end loop;`,
  );
