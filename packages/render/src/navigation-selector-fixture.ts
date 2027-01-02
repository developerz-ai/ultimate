// How the fake DOM of the router's tests (navigation-dom-fixture.ts) reads a selector.

/** What is asked about an element. */
interface Selected {
  readonly tagName: string;
  getAttribute(name: string): string | null;
}

/**
 * `[a]`, `[a=v]`, `[a="v"]` and `[a~="v"]`, after a tag, `*` or nothing; `:not([src])` beside them. A value
 * without quotes is one name, as a browser has it: `[id=x,y]` is an error there.
 */
const CONDITION = /\[([\w:-]+)(?:(~?=)(?:"([^"]*)"|(-?[a-z_][\w-]*)))?\]|:not\(\[src\]\)/iy;
const TAG = /\*|[a-z][a-z0-9]*/iy;
const COMMA = /\s*,\s*/y;

/**
 * Whether an element is one that `selector` names: a list of compound selectors. Any other is refused, before an
 * element is looked at: `dialog h1` read as `dialog` answers with the wrong element, and the test that asked
 * never says so.
 */
export function compile(selector: string): (el: Selected) => boolean {
  const text = selector.trim();
  let at = 0;
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    at += found?.[0].length ?? 0;
    return found;
  };
  const refuse = (): never => {
    const unread = `the fake DOM cannot read "${text.slice(at)}" in "${selector}"`;
    throw new DOMException(unread, 'SyntaxError');
  };
  const compound = (): ((el: Selected) => boolean) => {
    const from = at;
    const tag = take(TAG)?.[0].toUpperCase() ?? '*';
    const conditions: ((el: Selected) => boolean)[] = [];
    for (let found = take(CONDITION); found !== null; found = take(CONDITION)) {
      const { 1: name, 2: op, 3: quoted, 4: bare = '' } = found;
      const value = quoted ?? bare;
      conditions.push((el) => {
        const said = el.getAttribute(name ?? 'src');
        if (name === undefined || said === null) return name === undefined && said === null;
        if (op === undefined) return true;
        return op === '=' ? said === value : said.split(/\s+/).includes(value);
      });
    }
    if (at === from) refuse();
    return (el) => (tag === '*' || tag === el.tagName) && conditions.every((holds) => holds(el));
  };
  const any = [compound()];
  while (at < text.length) {
    if (take(COMMA) === null) refuse();
    any.push(compound());
  }
  return (el) => any.some((holds) => holds(el));
}
