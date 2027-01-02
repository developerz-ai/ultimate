// How the fake DOM of the router's tests (navigation-dom-fixture.ts) reads a selector.

/**
 * One compound selector: a tag and attribute conditions, optionally excluding a `src`. Any other is refused:
 * `dialog h1` read as `dialog` answers with the wrong element, and the test that asked never says so.
 */
interface Simple {
  readonly tag: string;
  readonly conditions: readonly { name: string; op: string | undefined; value: string }[];
  readonly notSrc: boolean;
}

/** What is asked about an element. */
interface Selected {
  readonly tagName: string;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
}

const parse = (selector: string): readonly Simple[] =>
  selector.split(',').map((part) => {
    const text = part.trim();
    const notSrc = text.includes(':not([src])');
    const clean = text.replace(':not([src])', '');
    const tag = /^(?:\*|[a-z0-9]*)/i.exec(clean)?.[0] ?? '';
    const condition = /\[([\w:-]+)(?:(~?=)"?([^"\]]*)"?)?\]/g;
    const unread = clean.slice(tag.length).replace(condition, '');
    if (unread !== '')
      throw new DOMException(
        `the fake DOM cannot read "${unread}" in "${selector}"`,
        'SyntaxError',
      );
    const conditions = [...clean.matchAll(condition)].map((m) => ({
      name: m[1] ?? '',
      op: m[2],
      value: m[3] ?? '',
    }));
    return { tag: tag === '*' ? '' : tag.toUpperCase(), conditions, notSrc };
  });

export const matches = (el: Selected, selector: string): boolean =>
  parse(selector).some(
    (simple) =>
      (simple.tag === '' || simple.tag === el.tagName) &&
      !(simple.notSrc && el.hasAttribute('src')) &&
      simple.conditions.every(({ name, op, value }) => {
        const said = el.getAttribute(name);
        if (said === null) return false;
        if (op === undefined) return true;
        if (op === '~=') return said.split(/\s+/).includes(value);
        return said === value;
      }),
  );
