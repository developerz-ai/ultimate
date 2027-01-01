// Single responsibility: the text of `ultimate_maintain_partitions`, the one function that creates and
// retires partitions, and of the statement that locks it down. It runs as its OWNER (`security
// definer`), so the serving role, which owns nothing, can ask for the next partition. All it can
// ask about is the list the migration wrote into the body: a table, its interval, its retention.

import { isJsonObject } from '@ultimat3/core';
import type { CatalogFunction } from './catalog';
import { APP_ROLE } from './row-security-roles';
import { identifier, literal } from './sql';

export const PARTITION_FUNCTION = 'ultimate_maintain_partitions';

/**
 * What a release up to 33.3 wrote. It runs with the rights of whoever calls it, so it lets nobody do
 * more than they could, and no migration touches it: the pods of that release call it until the last
 * one is gone, and a rollback finds it as it was, whoever may execute it.
 */
export const EARLIER_PARTITION_FUNCTION = 'ultimate_partitions';

/** `_p20261101`: the suffix every partition carries — its lower bound, UTC, `YYYYMMDD`. */
export const PARTITION_SUFFIX_BYTES = 10;

/**
 * How a retiring partition's comment begins, so a detached orphan is known to be this package's. The
 * end of its range follows (`retiringComment`): the catalog forgets that with the detach.
 */
export const RETIRING_COMMENT = 'ultimate:partition-retiring';

/**
 * The whole comment. `end` is as Postgres writes a timestamp in ISO, in UTC. `parent` is the oid of the
 * table it was a partition of: the catalog forgets that too, and its name may be an older table's.
 */
export const retiringComment = (end: string, parent?: string): string =>
  `${RETIRING_COMMENT} until ${end}${parent === undefined ? '' : ` of ${parent}`}`;

/**
 * The widest range one call of the owner's may make partitions over, in intervals: 27 years of days.
 * A bound on a loop whose ends the caller names, never a quota.
 */
export const PARTITION_RANGE_MAX = 10_000;

/** One table a role that does not own it may ask about, and everything it can have done to it. */
export interface PartitionRegistration {
  readonly table: string;
  readonly kind: string;
  readonly unit: string;
  readonly ahead: number;
  /** `retain`, in milliseconds. `null` keeps every partition. */
  readonly keepMs: number | null;
}

/** What the function says of a table that is not on its list, and `partition-refused.ts` reads. */
export const PARTITION_UNREGISTERED = 'no migration registered table';

/** What it says to a role that may not insert into the table it names. */
export const PARTITION_INSERT_REFUSED = 'only for a role with insert on table';

/** What it says to a role that asks for partitions of the past: they are its owner's to make. */
export const PARTITION_BACKFILL_REFUSED = 'partitions before the current one are for the owner of';

/** What it says to the table's owner of a partition it may not close (`partitionsLeftOpen`). */
export const PARTITION_LEFT_OPEN = 'may be read past the policy of its table';

/** The label of `partitionLockdownSql`: what says, in a migration's text, that it is this block. */
export const PARTITION_LOCKDOWN = 'ultimate_partitions_lockdown';

/**
 * One end of the range the partition `c` holds, as the catalog has it, in UTC. `null` where it has
 * none: an open end, a default partition, a table that is no partition. For a session that prints ISO
 * dates in UTC alone: the function sets both for itself, `generate-partition-run.ts` for its look.
 */
export const partitionEnd = (end: 'from' | 'to'): string =>
  `(regexp_match(pg_get_expr(c.relpartbound, c.oid), '${end.toUpperCase()} \\(''([^'']+)''\\)'))[1]::timestamp`;

/**
 * Where the range of `c` ends, a partition or one that was marked and is detached. A mark of a release
 * up to 33.3 holds no end: `null` like an open one, so no clock says that it has expired.
 */
export const RANGE_END = `case when c.relispartition then ${partitionEnd('to')}
        else substring(obj_description(c.oid, 'pg_class') from '^${RETIRING_COMMENT} until ([-0-9:. ]+)(?: of [0-9]+)?$')::timestamp end`;

/**
 * Whether the mark of a detached `c` is for the table `parent` (an oid), or for none: a name goes from
 * one table to the next, and the one that has it now may keep its partitions for a shorter time.
 */
export const markedFor = (parent: string): string =>
  `coalesce(substring(obj_description(c.oid, 'pg_class') from '^${RETIRING_COMMENT} until .* of ([0-9]+)$')::oid, ${parent}) is not distinct from ${parent}`;

const NAME = identifier(PARTITION_FUNCTION).text;

/**
 * Whether `c` is one to retire: the table owner's, or attached to it and another role's whose rights
 * this run has. One that is detached and another's is that role's, whatever its name and mark say, and
 * so is another table's.
 */
const RETIRED_HERE = `case when h.inhrelid is null then c.relowner = parent_owner and ${markedFor('parent_oid')}
        else c.relowner = parent_owner or pg_has_role(case when owns then caller else current_user::text end, c.relowner, 'USAGE') end`;

/** The argument types, as `revoke`, `grant`, `alter function` and `to_regprocedure` name them. */
export const PARTITION_SIGNATURE = `${NAME}(text, text, text, integer, bigint, timestamptz, timestamptz)`;

/** How the statement that writes it opens, which tells it from an overload in a migration's text. */
export const PARTITION_CREATE = `create or replace function ${NAME}(parent text, kind text, unit text, ahead integer, keep_ms bigint, instant timestamptz default now(), since timestamptz default null) returns jsonb`;

/** A bound, spelled independently of `DateStyle` and `TimeZone`: UTC, ISO. */
const bound = (at: string): string =>
  `case when kind = 'date' then to_char(${at}, 'YYYY-MM-DD') ` +
  `else to_char(${at}, 'YYYY-MM-DD HH24:MI:SS') || '+00' end`;

/**
 * The list as a SQL literal, in name order so the same entities are the same text. `$` is escaped:
 * a table may be named `a$partitions$`, which would end the dollar quote the literal sits in.
 */
function registryLiteral(tables: readonly PartitionRegistration[]): string {
  const entries = [...tables]
    .sort((a, b) => (a.table < b.table ? -1 : 1))
    .map(({ table, kind, unit, ahead, keepMs }) => [table, { kind, unit, ahead, keep_ms: keepMs }]);
  const json = JSON.stringify(Object.fromEntries(entries)).replaceAll('$', '\\u0024');
  return `${literal(json).text}::jsonb`;
}

/** The function's own arguments, as `pg_get_function_identity_arguments` spells them. */
const PARTITION_ARGUMENTS =
  'parent text, kind text, unit text, ahead integer, keep_ms bigint, instant timestamp with time zone, since timestamp with time zone';

const REGISTRY = /^ {2}registered jsonb := (E?)'((?:[^']|'')*)'::jsonb -> parent;$/m;

/**
 * `registryLiteral` read back, from the function as the catalog holds it. Another function of that name,
 * and a list somebody wrote by hand that is not one, register nothing: nobody knows what they make.
 */
export function registeredPartitions(
  fn: Pick<CatalogFunction, 'name' | 'arguments' | 'definition'>,
): readonly PartitionRegistration[] {
  if (fn.name !== PARTITION_FUNCTION || fn.arguments !== PARTITION_ARGUMENTS) return [];
  const [, escaped, text = 'null'] = REGISTRY.exec(fn.definition) ?? [];
  const json = text.replaceAll("''", "'");
  const held = parsedJson(escaped === 'E' ? json.replaceAll('\\\\', '\\') : json);
  if (!isJsonObject(held)) return [];
  return Object.entries(held).flatMap(([table, entry]) => {
    if (!isJsonObject(entry)) return [];
    const { kind, unit, ahead, keep_ms: keepMs } = entry;
    return typeof kind === 'string' && typeof unit === 'string' && typeof ahead === 'number'
      ? [{ table, kind, unit, ahead, keepMs: typeof keepMs === 'number' ? keepMs : null }]
      : [];
  });
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // The server would refuse the same text at the first call, and say so there.
    return undefined;
  }
}

/**
 * The call that makes the current partition and `ahead` more, by the clock of whoever runs it or as
 * of `at`, and retires none. Every argument is there, and typed, so that it can only ever mean the
 * function here.
 */
export const partitionCallSql = (table: Omit<PartitionRegistration, 'keepMs'>, at?: Date): string =>
  `select ${NAME}(${[
    literal(table.table).text,
    literal(table.kind).text,
    literal(table.unit).text,
    String(table.ahead),
    `null::bigint, ${at === undefined ? 'now()' : `${literal(at.toISOString()).text}::timestamptz`}, null::timestamptz`,
  ].join(', ')});`;

/**
 * Creates every partition from `since`'s (the current one when `since` is null) through `ahead`
 * past `instant`'s. A partition that exists is left alone, so a double fire is a no-op, and so is one
 * that holds the period under another name: those of a table that was renamed keep theirs. With
 * `keep_ms` not null it also judges every `<parent>_pYYYYMMDD` past its retention, and each attached
 * one of another table's name that says the first day it holds. Detached, its mark says whose it was.
 *
 * Who asks decides what is believed. `caller` is the role the session acts as, which running as the
 * owner does not change:
 *
 * - one that holds the table owner's rights could run every statement here itself, so its arguments
 *   are taken as given. It gets the NAMES of the expired partitions, their schema and their states (`attached`,
 *   `pending` for a `detach … concurrently` interrupted, `detached` for one that died before its
 *   drop) and retires them without a lock on the parent (`generate-partition-run.ts`);
 * - any other names a table from the list the migration wrote, one it may insert into: `execute` is
 *   the function's, not a table's, and outlives the grant it was given for. Nothing else it passes
 *   makes a partition: `kind`, `unit`, `ahead` and the retention are the list's, since one year-wide
 *   partition among monthly ones would block the calendar and `keep_ms => 0` would drop every row,
 *   and the window is the SERVER's clock and `ahead` past it, since a caller that moves it could
 *   fill the catalog call by call. So a second call makes nothing. `since` is refused, not ignored:
 *   a backfill told its partitions exist would fail at its first row. `detach … concurrently`
 *   cannot run in a function, so the OLDEST expired partition is detached and dropped here, by the
 *   same clock: `instant` can keep one longer and never take one early.
 *
 * Every name is resolved in `pg_catalog` alone. The function serves the tables of its own schema and
 * looks in no other: a name there that is no partitioned table is refused, whatever a schema further
 * along a path holds under it. Its schema rides second on its own `search_path`
 * (`partitionLockdownSql`), is read off it by the first expression to run, and is taken off the path
 * by the second. A partition of a table with row security gets it
 * enabled and forced with no policy: a read through the table never asks a partition's, and one
 * that names the partition finds nothing. That holds for a partition of a partition, and for one
 * another role owns where the function may alter it. Where it may not, the table's owner gets an
 * error, and any other role the partition's name in `open`: the next partition is made first, and
 * `maintainPartitions` fails after it.
 *
 * The table is locked before the partition, the order every query takes them in, so closing the ones
 * an older release made deadlocks nobody. It is locked before a partition is made or retired too, and
 * the catalog asked again, by name and by bounds: of two runs at once, one works and the other finds it
 * done. Whether it has row security is read once, after the last partition is made: a call that waited
 * while a migration gave the table its policy closes what it made since, and one that waited while the table was
 * replaced makes nothing by the rights it had over the old one. An isolation level that would answer
 * from before the lock is refused, and the runner and the migrations name theirs. What is
 * dropped is judged again under its own lock, by its OID, and never by its name alone: the name may
 * be another table's by then. A detached one is asked for its rows too, under no lock but its own,
 * since that can be a scan: a call that holds the table already leaves it to the next run. It is asked since its mark may be older
 * than what somebody has done with it, and by the end the mark has under that lock, since somebody may
 * have corrected it in the wait: Postgres answers from the CHECK that a concurrent detach
 * leaves, and reads the table only where there is none. Its FORCE goes first, which would refuse an
 * owner without BYPASSRLS that question. Nor does the name say what a partition holds: it has expired when the
 * end of its range has, and one without an end never does; and one that hangs in another table by then
 * is that table's. What has a due partition's name and does
 * not hold that period is an error, since the rows of it would have nowhere to go. So is one whose
 * detach was interrupted: whether it was to go or to stay is not for the function to say.
 */
export const partitionFunctionSql = (tables: readonly PartitionRegistration[]): string =>
  `${PARTITION_CREATE} language plpgsql set datestyle = 'ISO, YMD' set timezone = 'UTC' set row_security = 'off' set constraint_exclusion = 'on' as $partitions$
declare
  home text := (pg_catalog.current_schemas(false))[2];
  pinned text := pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  registered jsonb := ${registryLiteral(tables)} -> parent;
  caller text := coalesce(nullif(current_setting('role'), 'none'), session_user::text);
  parent_oid oid; parent_owner oid; guarded boolean; owns boolean; pending boolean; past boolean; locked boolean := false;
  step interval; head timestamp; low timestamp; high timestamp; cut timestamp; ends timestamp;
  part text; part_oid oid; child record; held oid[]; starts timestamp[]; stops timestamp[];
  created text[] := '{}'; dropped text[] := '{}'; expired jsonb := '[]'; opened jsonb := '[]';
begin
  select c.oid, c.relowner into parent_oid, parent_owner
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = home and left(home, 3) <> 'pg_' and c.relname = parent and c.relkind = 'p';
  if not found then
    raise exception 'X_MIGRATION_PARTITION_CHANGE: table % is not partitioned, and its entity declares partitionBy', parent
      using errcode = '42809', hint = 'Postgres cannot partition a table in place: declare a new entity with partitionBy, run partitions() with from: <its oldest row>, then backfill() it';
  end if;
  owns := pg_has_role(caller, parent_owner, 'USAGE');
  if not owns then
    if registered is null then
      raise exception 'X_MIGRATION_PARTITION_CHANGE: ${PARTITION_UNREGISTERED} % as partitioned', parent
        using errcode = '42809', hint = 'x db gen "partitions" registers every entity that declares partitionBy, then x db migrate';
    end if;
    if not has_any_column_privilege(caller, parent_oid, 'INSERT') then
      raise exception '${PARTITION_FUNCTION}: ${PARTITION_INSERT_REFUSED} %, which % is not', parent, caller
        using errcode = '42501', hint = 'grant insert on the table to that role, as the migrator';
    end if;
    if since is not null then
      raise exception '${PARTITION_FUNCTION}: ${PARTITION_BACKFILL_REFUSED} table %', parent
        using errcode = '42501', hint = 'make the same call as the migrator, which owns the table';
    end if;
    kind := registered ->> 'kind';
    unit := registered ->> 'unit';
    ahead := (registered ->> 'ahead')::integer;
    if keep_ms is not null then keep_ms := (registered ->> 'keep_ms')::bigint; end if;
  end if;
  instant := coalesce(instant, now());
  step := ('1 ' || unit)::interval;
  head := date_trunc(unit, (case when owns then instant else now() end) at time zone 'UTC');
  low := least(head, coalesce(date_trunc(unit, since at time zone 'UTC'), head));
  high := head + step * ahead;
  if not (low >= '0001-01-01' and high < '9999-01-01'
    and extract(epoch from high - low) <= ${PARTITION_RANGE_MAX} * extract(epoch from step)) then
    raise exception '${PARTITION_FUNCTION}: % to % is no range to make % partitions over', low, high, unit
      using errcode = '22023', hint = 'one call makes at most ${PARTITION_RANGE_MAX}, between the years 1 and 9998: pass from as the oldest row''s instant';
  end if;
  while low <= high loop
    part := parent || '_p' || to_char(low, 'YYYYMMDD');
    loop
      part_oid := to_regclass(format('%I.%I', home, part));
      if part_oid is null then
        if held is null then
          select coalesce(array_agg(c.oid), '{}'), array_agg(coalesce(${partitionEnd('from')}, '-infinity')), array_agg(coalesce(${partitionEnd('to')}, 'infinity'))
            into held, starts, stops from pg_inherits h join pg_class c on c.oid = h.inhrelid
            where h.inhparent = parent_oid and pg_get_expr(c.relpartbound, c.oid) <> 'DEFAULT';
        end if;
        select p.id into part_oid from unnest(held, starts, stops) as p(id, start, stop) where p.start <= low and p.stop >= low + step limit 1;
      end if;
      exit when part_oid is not null or locked;
      if current_setting('transaction_isolation') not like 'read %' then
        raise exception '${PARTITION_FUNCTION}: a partition is not made under %', current_setting('transaction_isolation')
          using errcode = '25000', hint = 'begin isolation level read committed: the state of the table is read after its lock';
      end if;
      execute format('lock table only %I.%I in access exclusive mode', home, parent);
      locked := true;
      held := null;
    end loop;
    if part_oid is null then
      execute format('create table %I.%I partition of %I.%I for values from (%L) to (%L)',
        home, part, home, parent, ${bound('low')}, ${bound('low + step')});
      if pg_get_userbyid(parent_owner) <> current_user then
        execute format('alter table %I.%I owner to %I', home, part, pg_get_userbyid(parent_owner));
      end if;
      created := created || part;
    elsif exists (select from pg_inherits h where h.inhrelid = part_oid and h.inhparent = parent_oid and h.inhdetachpending) then
      raise exception '${PARTITION_FUNCTION}: the detach of % was interrupted, and no insert reaches it. As the owner, one after the other: %', part_oid::regclass,
        (select format('alter table %I.%I detach partition %s finalize; alter table %I.%I attach partition %s %s',
          home, parent, c.oid::regclass, home, parent, c.oid::regclass, pg_get_expr(c.relpartbound, c.oid)) from pg_class c where c.oid = part_oid)
        using errcode = '55000', hint = 'the first ends the detach, the second hangs the same rows in again';
    elsif not exists (select from pg_inherits h join pg_class c on c.oid = h.inhrelid
      where c.oid = part_oid and h.inhparent = parent_oid and pg_get_expr(c.relpartbound, c.oid) <> 'DEFAULT'
      and coalesce(${partitionEnd('from')}, low) <= low and coalesce(${partitionEnd('to')}, low + step) >= low + step) then
      raise exception '${PARTITION_FUNCTION}: % has the name of the partition of % from % and does not hold it', part, parent, low
        using errcode = '42P07', hint = 'rename or drop it: a row of its period has no partition to go to';
    end if;
    low := low + step;
  end loop;
  select c.relrowsecurity into guarded from pg_class c
    where c.oid = parent_oid and c.relowner = parent_owner and c.oid = to_regclass(format('%I.%I', home, parent));
  if not found then
    raise exception '${PARTITION_FUNCTION}: table % was replaced while this call waited for it', parent
      using errcode = '40001', hint = 'make the same call again';
  end if;
  if guarded then
    for child in with recursive tree as (select h.inhrelid from pg_inherits h where h.inhparent = parent_oid
        union select h.inhrelid from pg_inherits h join tree on h.inhparent = tree.inhrelid)
      select c.oid::regclass as name, c.relkind in ('r', 'p') and pg_has_role(current_user, c.relowner, 'USAGE') as closes
      from tree join pg_class c on c.oid = tree.inhrelid
      where not (c.relrowsecurity and c.relforcerowsecurity) order by c.relname loop
      if child.closes then
        execute format('lock table only %I.%I in access exclusive mode', home, parent);
        locked := true;
        continue when not exists (with recursive over as (select h.inhparent from pg_inherits h where h.inhrelid = child.name
            union select h.inhparent from pg_inherits h join over on h.inhrelid = over.inhparent)
          select from over where over.inhparent = parent_oid);
        execute format('alter table %s enable row level security, force row level security', child.name);
      else
        opened := opened || jsonb_build_object('name', child.name::text, 'owner', pg_get_userbyid(parent_owner));
      end if;
    end loop;
    if owns and opened <> '[]' then
      raise exception '${PARTITION_FUNCTION}: a partition of % ${PARTITION_LEFT_OPEN}, and % may not alter it', parent, current_user
        using errcode = '42501', detail = opened::text, hint = 'give it to the owner of the table, as its own owner or a superuser';
    end if;
  end if;
  if keep_ms is not null and opened = '[]' then
    cut := (case when owns then instant else least(instant, now()) end at time zone 'UTC')
      - make_interval(secs => keep_ms / 1000.0);
    for child in select c.oid as id, c.relname::text as name, case when h.inhrelid is null then 'detached'
      when h.inhdetachpending then 'pending' else 'attached' end as state,
      ${RANGE_END} as until
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      left join pg_inherits h on h.inhrelid = c.oid and h.inhparent = parent_oid
      where n.nspname = home and c.relkind = 'r' and ${RETIRED_HERE}
      and right(c.relname, ${PARTITION_SUFFIX_BYTES}) ~ '^_p[0-9]{8}$'
      and (left(c.relname, -${PARTITION_SUFFIX_BYTES}) = parent or right(c.relname, 8) = to_char(${partitionEnd('from')}, 'YYYYMMDD')
        or obj_description(c.oid, 'pg_class') ~ (' of ' || parent_oid || '$'))
      and (h.inhrelid is not null or not c.relispartition) order by c.relname loop
      continue when coalesce(child.until > cut, true);
      if owns then
        expired := expired || jsonb_build_object('schema', home, 'name', child.name, 'state', child.state);
        continue;
      end if;
      if child.state <> 'detached' then
        execute format('lock table only %I.%I in access exclusive mode', home, parent);
        locked := true;
      end if;
      continue when to_regclass(format('%I.%I', home, child.name)) is distinct from child.id or locked and child.state = 'detached';
      execute format('lock table only %I.%I in access exclusive mode', home, child.name);
      select h.inhdetachpending, ${RANGE_END} into pending, ends from pg_class c
        left join pg_inherits h on h.inhrelid = c.oid and h.inhparent = parent_oid
        where c.oid = child.id and c.oid = to_regclass(format('%I.%I', home, child.name))
        and ${RETIRED_HERE} and (h.inhrelid is not null or not c.relispartition) and ${RANGE_END} <= cut;
      continue when not found or locked and pending is null;
      if pending is not null then
        execute format('alter table %I.%I detach partition %I.%I', home, parent, home, child.name)
          || case when pending then ' finalize' else '' end;
      else
        execute format('alter table %I.%I no force row level security', home, child.name);
        execute format('select exists (select from %I.%I where %I >= %L)', home, child.name,
          (select a.attname from pg_partitioned_table p join pg_attribute a on a.attrelid = p.partrelid and a.attnum = p.partattrs[0]
            where p.partrelid = parent_oid), ends) into past;
        if past then
          raise exception '${PARTITION_FUNCTION}: % was marked to be dropped with its range up to %, and holds rows from then on, so it is kept. As its owner: %',
            child.name, ends, format('comment on table %I.%I is null', home, child.name)
            using errcode = '55000', hint = 'it is then a table of its own, to attach again or to look at';
        end if;
      end if;
      execute format('drop table %I.%I', home, child.name);
      dropped := dropped || child.name;
      exit;
    end loop;
  end if;
  return jsonb_build_object('created', to_jsonb(created), 'expired', expired, 'dropped', to_jsonb(dropped))
    || case when opened = '[]' then '{}' else jsonb_build_object('open', opened) end;
end $partitions$;`;

/**
 * What makes the function safe to hand out, in one statement and in this order: `execute` taken
 * from `public`, then the owner's rights with the pinned path, then `execute` for each role that
 * may INSERT into a registered table, or into some of its columns, its owner for one: the function's
 * own question, so a role it would serve is never one that may not call it. Whatever the operator named it, that is
 * the role whose inserts fail when the partitions run out. `x_app` gets it too: on the engines whose
 * roles are ours its table grants come only at boot. Until it has run, the function is an ordinary one.
 *
 * It runs as the migrator, on the migrator's own `search_path`: that is read, then narrowed to
 * `pg_catalog` before the first call and put back after the last: on a server upgraded from Postgres
 * 14 every role may create in the schema, and a name here must mean the database's own function.
 */
export const partitionLockdownSql = (tables: readonly PartitionRegistration[]): string =>
  `do $partitions$
<<"${PARTITION_LOCKDOWN}">>
declare
  home text := pg_catalog.current_schema();
  path text := pg_catalog.current_setting('search_path');
  pinned text := pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  fn text := format('%I.${PARTITION_SIGNATURE}', home);
  writer record;
begin
  execute format('revoke all on function %s from public', fn);
  execute format('alter function %s security definer set search_path = pg_catalog, %I, pg_temp', fn, home);
  for writer in select r.rolname from pg_roles r where r.rolname = '${APP_ROLE}' or exists (
    select from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = home and c.relkind = 'p' and not r.rolsuper and r.rolname !~ '^pg_'
    and c.relname in (select jsonb_object_keys(${registryLiteral(tables)}))
    and has_any_column_privilege(r.oid, c.oid, 'INSERT')) loop
    execute format('grant execute on function %s to %I', fn, writer.rolname);
  end loop;
  perform set_config('search_path', path, true);
end $partitions$;`;

/** The label of the block below. */
export const PARTITION_HERE = 'ultimate_partitions_here';
/** What it says, and `partition-refused.ts` reads. */
export const PARTITION_ELSEWHERE = 'its partitions function is in schema';

/**
 * Ahead of a function that is written over a recorded one: that one is in the schema the migration
 * works in. In another `create or replace` would make a second, which serves no table of the first.
 * The catalog is asked, since a path may name neither. A schema that has its own goes on whatever the
 * others hold: test workers share a database with one each, and a second is made in none that way.
 * Where it is in no schema at all there is nothing to stand beside.
 */
export const PARTITION_HERE_SQL = `do $partitions$
<<"${PARTITION_HERE}">>
declare
  home text := pg_catalog.current_schema();
  path text := pg_catalog.current_setting('search_path');
  pinned text := pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  there text;
begin
  select min(n.nspname::text) into there from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.proname = '${PARTITION_FUNCTION}' and left(n.nspname, 3) <> 'pg_'
    and format('(%s)', oidvectortypes(p.proargtypes)) = '${PARTITION_SIGNATURE.slice(NAME.length).replaceAll('timestamptz', 'timestamp with time zone')}'
    having not bool_or(n.nspname = home);
  if there is not null then
    raise exception '${PARTITION_ELSEWHERE} %, and this migration works in %', there, home
      using errcode = '42P07', detail = format('alter role %I in database %I set search_path = %I', current_user, current_database(), there);
  end if;
  perform set_config('search_path', path, true);
end $partitions$;`;

/** Both statements, in apply order: what one migration writes and the next one compares. */
export const partitionSetupSql = (tables: readonly PartitionRegistration[]): readonly string[] => [
  partitionFunctionSql(tables),
  partitionLockdownSql(tables),
];
