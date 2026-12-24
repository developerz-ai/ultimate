// Which HTML element does what while a page is read: the element lists of the standard's "tree
// construction", as sets. The reading itself is `html-tree.ts`.

export const words = (text: string): ReadonlySet<string> => new Set(text.split(' '));
const without = (tags: Iterable<string>, tag: string): string[] =>
  [...tags].filter((other) => other !== tag);

/** Elements with no content and no end tag. */
export const VOID_TAGS = words(
  'area base basefont bgsound br col embed frame hr img input keygen link meta param source track wbr',
);
/**
 * Elements whose content is text up to their own end tag, whatever it looks like. `noscript` is one
 * because a browser runs scripts, so it reads none of the markup inside.
 */
export const TEXT_ONLY = words('iframe noembed noframes noscript script style textarea title xmp');
/** Before the body, these go in the head; any other tag opens the body. */
export const HEAD_TAGS = words(
  'base basefont bgsound link meta title noscript noframes style script template',
);
export const HEADINGS = words('h1 h2 h3 h4 h5 h6');
export const RUBY = words('rb rt rp rtc');

const BLOCKS = words(
  'address article aside blockquote center details dialog dir div dl fieldset figcaption figure ' +
    'footer header hgroup listing main menu nav ol p pre search section summary ul',
);
/** Each ends the `<p>` it is written in. */
export const CLOSES_P = new Set([
  ...BLOCKS,
  ...HEADINGS,
  ...words('dd dt form hr li plaintext table xmp'),
]);
/** End tags that close what is still open inside, when their own element is open at all. */
export const CLOSES_OWN = new Set([...BLOCKS, ...words('applet button marquee object select')]);
/** Closed without an end tag when what holds them ends. */
export const IMPLIED = words('dd dt li optgroup option p rb rp rt rtc');
const SECTIONS = words('tbody tfoot thead');
export const TABLE_PARTS = new Set([...SECTIONS, ...words('caption col colgroup td th tr')]);
/** Text and elements put straight into one of these land BEFORE the table. */
export const FOSTERING = new Set([...SECTIONS, ...words('table tr')]);
/** Apart from the text round them: a `<b>` left open outside does not reach inside, nor out. */
export const MARKED = words('applet caption marquee object td template th');
/** Placed where they are written, with no unclosed `<b>` opened again round them. */
export const PLAIN = new Set([
  ...without(CLOSES_P, 'xmp'),
  ...HEAD_TAGS,
  ...RUBY,
  ...words('iframe noembed param source textarea track'),
]);

/**
 * Every tag of a page searches the elements open round it, up to 512 of them. So a group of tags a
 * search looks for or stops at is one bit, and an element carries the sum of its own (`kindsOf`).
 */
const KINDS = new Map<string, number>();
let next = 1;
const kind = (tags: Iterable<string>): number => {
  const bit = next;
  next *= 2;
  for (const tag of tags) KINDS.set(tag, (KINDS.get(tag) ?? 0) | bit);
  return bit;
};
export const kindsOf = (tag: string): number => KINDS.get(tag) ?? 0;

const TABLE = kind(['table']);
const ROW = kind(['tr']);
const SECTION = kind(SECTIONS);
const COLUMNS = kind(['colgroup']);
export const CELL = kind(['td', 'th']);
export const HEADING = kind(HEADINGS);
export const ITEM = kind(['li']);
export const DEFINITION = kind(['dd', 'dt']);
/** The nearest of these says which part of a table the next tag stands in. */
export const TABLE_CONTEXT = kind([...TABLE_PARTS, 'table']);
/** What a part of a table is put in. Every other part goes in the table itself. */
export const holderOf = (part: string): number => {
  if (part === 'td' || part === 'th') return ROW | TABLE;
  if (part === 'tr') return SECTION | TABLE;
  return part === 'col' ? COLUMNS | TABLE : TABLE;
};

/** Where the search for an open element stops: an outer list or table is not this tag's business. */
export const SCOPE = kind(words('applet caption html marquee object select table td template th'));
export const BUTTON_SCOPE = SCOPE | kind(['button']);
export const LIST_SCOPE = SCOPE | kind(['ol', 'ul']);
export const TABLE_SCOPE = kind(['html', 'table', 'template']);
export const DOCUMENT_SCOPE = kind(['html', 'template']);
/** What the end tag of any other element never closes across. */
export const SPECIAL = kind([
  ...without(CLOSES_P, 'dialog'),
  ...VOID_TAGS,
  ...HEAD_TAGS,
  ...words(
    'applet body button caption colgroup frameset head html iframe marquee noembed object select ' +
      'tbody td textarea tfoot th thead tr',
  ),
]);
/** HTML inside a drawing: no search from inside it reaches the page round the drawing. */
export const EDGE = kind([]);

/** Elements of a drawing or a formula whose content is HTML again. */
export const HTML_INSIDE = {
  svg: words('foreignobject desc title'),
  math: words('mi mo mn ms mtext'),
};
/** HTML written straight into a drawing ends the drawing. */
export const ENDS_DRAWING = words(
  'b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li ' +
    'listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var',
);
