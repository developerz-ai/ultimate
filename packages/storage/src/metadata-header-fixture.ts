// Single responsibility: the one table of object metadata the header rule is proved on, read by
// every disk. The rows are the 33.x ones, unedited: what that major warned of is refused here.

/** `warned`: the local and memory disks of 33.x kept it with a warning, and here it is `X_INVARIANT`. */
export type MetadataVerdict = 'taken' | 'warned';

export const METADATA: readonly (readonly [
  metadata: Readonly<Record<string, string>>,
  verdict: MetadataVerdict,
])[] = [
  [{}, 'taken'],
  [{ uploadedBy: 'user-1', 'x-kind': 'invoice' }, 'taken'],
  [{ encoded: encodeURIComponent('żółw.pdf') }, 'taken'],
  [{ empty: '' }, 'taken'],
  [{ spaced: 'a ~ b' }, 'taken'],
  [{ "it's|a.token": 'x' }, 'taken'],
  [{ plain: 'x', accent: 'żółw' }, 'warned'],
  [{ emoji: '👋' }, 'warned'],
  [{ lines: 'a\nb' }, 'warned'],
  [{ tab: 'a\tb' }, 'warned'],
  [{ del: 'a\u007fb' }, 'warned'],
  [{ 'a b': 'x' }, 'warned'],
  [{ 'title:': 'x' }, 'warned'],
  [{ nazwę: 'x' }, 'warned'],
  [{ '': 'x' }, 'warned'],
];
