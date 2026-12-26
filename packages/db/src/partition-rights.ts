// Single responsibility: who may execute `ultimate_partitions`, over the migration that replaces it
// and over its rollback. No text says who was given the older one, or taken it: the migration reads
// that off the catalog of the database it runs on and leaves it on the function, as a comment.

import { PARTITION_FUNCTION_RETIRED_SQL, PARTITION_SIGNATURE } from './partition-function';

/** The label of both blocks below: what says, in a migration's text, that it is one of them. */
export const PARTITION_RIGHTS = 'ultimate_partitions_rights';
/** How the comment begins. What follows is one list a migration, the last one's first. */
const NOTE = 'ultimate:rights-before';

/** The signature before `since`, as the statement that drops it names it. */
const RETIRED_SIGNATURE = PARTITION_FUNCTION_RETIRED_SQL.replace(
  'drop function if exists ',
  '',
).replace(/;$/, '');

/** Everybody's right on the function `at` (an oid) but its owner's, PUBLIC's own default included. */
const rightsOn = (at: string): string =>
  `(select coalesce(jsonb_agg(jsonb_build_object('to', a.grantee::bigint, 'on', a.is_grantable)), '[]')
    from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = ${at} and a.grantee <> p.proowner)`;

const listsOn = (at: string): string =>
  `coalesce(substring(obj_description(${at}, 'pg_proc') from '^${NOTE} (.*)$')::jsonb, '[]')`;

/** Gives the function `at` to each role of `rights`. An oid nobody has any more is nobody's. */
const give = (at: string, rights: string): string =>
  `for given in select case when g."to" = 0 then 'public' else quote_ident(r.rolname) end as who, g."on" as hands_on
    from jsonb_to_recordset(${rights}) as g("to" bigint, "on" boolean) left join pg_roles r on r.oid = g."to"
    where g."to" = 0 or r.oid is not null loop
    execute format('grant execute on function %s to %s', ${at}::regprocedure, given.who) || case when given.hands_on then ' with grant option' else '' end;
  end loop;`;

/** One block, on a path of its own (`partitionLockdownSql`'s reason). `older` is the function's signature before. */
const block = (older: string, body: string): string =>
  `do $partitions$
<<"${PARTITION_RIGHTS}">>
declare
  home text := pg_catalog.current_schema();
  path text := pg_catalog.current_setting('search_path');
  pinned text := pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  made oid := to_regprocedure(format('%I.${PARTITION_SIGNATURE}', home));
  older oid := coalesce(to_regprocedure(format('%I.${older}', home)), made);
  given record; lists jsonb; rights jsonb;
begin
  ${body}
  perform set_config('search_path', path, true);
end $partitions$;`;

/**
 * For `up`, once the new function is there and before the older one goes and the lockdown runs. A
 * replaced one has its rights still. One of another argument list is another function: who was given
 * the older one by name is given this one, as a replaced one would have kept it.
 */
export const keepPartitionRightsSql = (): string =>
  block(
    RETIRED_SIGNATURE,
    `rights := ${rightsOn('older')};
  execute format('comment on function %s is %L', made::regprocedure, '${NOTE} ' || (jsonb_build_array(rights) || ${listsOn('older')})::text);
  if older <> made then
    rights := (select coalesce(jsonb_agg(g), '[]') from jsonb_array_elements(rights) g where g ->> 'to' <> '0');
    ${give('made', 'rights')}
  end if;`,
  );

/**
 * For `down`, once the older one is there again and before the new one goes: exactly the rights it
 * had. Where nothing says which, the comment gone, those the new one has: no right is made up.
 */
export const restorePartitionRightsSql = (replacedInPlace: boolean): string =>
  block(
    replacedInPlace ? PARTITION_SIGNATURE : RETIRED_SIGNATURE,
    `lists := ${listsOn('made')};
  rights := coalesce(lists -> 0, ${rightsOn('made')});
  for given in select distinct case when a.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(a.grantee)) end as who
    from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = older and a.grantee <> p.proowner loop
    execute format('revoke all on function %s from %s cascade', older::regprocedure, given.who);
  end loop;
  ${give('older', 'rights')}
  execute format('comment on function %s is %L', older::regprocedure, case when jsonb_array_length(lists) > 1 then '${NOTE} ' || (lists - 0)::text end);`,
  );
