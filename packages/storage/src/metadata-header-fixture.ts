// Single responsibility: the one table of object metadata the header rule is proved on, read by
// every disk. A row says what a major does with it, so `next` reads the same table.

/** `warned`: kept with a warning by the local and memory disks of 33.x, refused by the next major. */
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
