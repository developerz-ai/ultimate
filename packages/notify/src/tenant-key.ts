// Whose notification a stored row is, when two orgs answer one `key`. The queue runs both, as its
// namespace holds the tenant; a store keyed by what the APP said would take the second for a replay of
// the first, and tell nobody.
//
// The first org to come keeps the key as the app said it. Only one that finds another's row there is
// kept apart: under the EMPTY key, which no app has (`job()` refuses one, and a notifier's is its
// job's), with the event it is of in the declared name beside it. An event key may be a caller's own
// text, so any place written INTO the key could be spelled there by another org.
//
// Not the tenant in the unique index, which would say it plainly: a pod of the release before inserts
// `on conflict (notifier, key, …)`, which needs that very index, and the index refuses the second row.

export interface Owned {
  /** The org the run acts under; absent for `tenant: 'none'`, and on a row an older release wrote. */
  readonly tenant?: string | undefined;
}

interface Place {
  readonly key: string;
  /** The declared name of the two that is in the row's identity: a channel's, a notifier's. */
  readonly name: string;
}

export const placeApart = (tenant: string, { key, name }: Place): Place => ({
  key: '',
  name: JSON.stringify([name, tenant, key]),
});

/**
 * One id for what one org said, in whichever of the two places its row is: `own_id`, under a unique
 * index. The first org's row may be swept while another decides where to write, and the place it frees is
 * then as good as the one apart. So no reader decides that there is one row: the index refuses a second.
 */
export const ownIdOf = (tenant: string, ...said: readonly string[]): string =>
  new Bun.CryptoHasher('sha256')
    .update(JSON.stringify([tenant, ...said]))
    .digest('hex')
    .slice(0, 32);

/**
 * The place as the app said it, of a row of `tenant`. A row kept apart is under the empty key AND
 * spells its own org there: a name that only looks like one is the caller's, and is left as written.
 */
export function placeSaid(place: Place, { tenant }: Owned): Place {
  if (place.key !== '' || tenant === undefined) return place;
  try {
    const parts: unknown = JSON.parse(place.name);
    if (!Array.isArray(parts) || parts.length !== 3) return place;
    const [name, org, key]: readonly unknown[] = parts;
    return typeof name === 'string' && org === tenant && typeof key === 'string'
      ? { key, name }
      : place;
  } catch {
    // Not kept apart: a store written by hand, under an empty key.
    return place;
  }
}

/** Another org's row. One that names no org is taken for the caller's own, as it was before. */
export const isForeign = (row: Owned, asked: Owned): boolean =>
  row.tenant !== undefined && asked.tenant !== undefined && row.tenant !== asked.tenant;
