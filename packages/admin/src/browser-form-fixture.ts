// TEST-ONLY. What a browser submits for a rendered page's native POST form, by the HTML rules: the
// successful controls, a select's pick (its first enabled option when none is marked), a text box
// without line breaks, CRLF on every line break — and the `required` controls that would stop it.

/** `lol-html` hands attributes and text back as written, entities included. */
const decoded = (text: string): string =>
  text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number(`0x${code}`)))
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&');

/** An input's value after its type's sanitisation: an unusable date is an empty box. */
const sanitised = (type: string, value: string): string => {
  if (type === 'hidden') return value;
  const line = value.replace(/[\r\n]/g, '');
  if (type === 'date') return /^\d{4,}-\d{2}-\d{2}$/.test(line) ? line : '';
  if (type === 'datetime-local') {
    return /^\d{4,}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(line) ? line : '';
  }
  return line;
};

export interface BrowserForm {
  /** Name → value of every successful control, as the form post carries it. */
  readonly entries: Record<string, string>;
  /** Controls whose `required` is not met: the browser stops the submit at the first of these. */
  readonly blocked: readonly string[];
}

interface OpenSelect {
  readonly name: string;
  readonly required: boolean;
  options: number;
  first: string | undefined;
  picked: { readonly value: string; readonly disabled: boolean; readonly at: number } | undefined;
}

/** The page's `<form method="post">`. A page with none answers no entries. */
export async function browserForm(html: string): Promise<BrowserForm> {
  const entries: Record<string, string> = {};
  const blocked: string[] = [];
  let inForm = false;
  let select: OpenSelect | undefined;
  let area = '';

  const put = (name: string, value: string): void => {
    entries[name] = value.replace(/\r\n?|\n/g, '\r\n');
  };

  await new HTMLRewriter()
    .on('form[method=post]', {
      element(el) {
        inForm = true;
        el.onEndTag(() => {
          inForm = false;
        });
      },
    })
    .on('input', {
      element(el) {
        const name = el.getAttribute('name');
        if (!inForm || name === null || el.hasAttribute('disabled')) return;
        const type = el.getAttribute('type') ?? 'text';
        const required = el.hasAttribute('required');
        if (type === 'checkbox' || type === 'radio') {
          const checked = el.hasAttribute('checked');
          if (checked) put(name, decoded(el.getAttribute('value') ?? 'on'));
          else if (required) blocked.push(name);
          return;
        }
        const value = sanitised(type, decoded(el.getAttribute('value') ?? ''));
        if (required && value === '') blocked.push(name);
        put(name, value);
      },
    })
    .on('select', {
      element(el) {
        const name = el.getAttribute('name');
        if (!inForm || name === null || el.hasAttribute('disabled')) return;
        const open: OpenSelect = {
          name,
          required: el.hasAttribute('required'),
          options: 0,
          first: undefined,
          picked: undefined,
        };
        select = open;
        el.onEndTag(() => {
          select = undefined;
          // The placeholder label option: the first one, with an empty value.
          const placeholder = open.picked?.at === 0 && open.picked.value === '';
          const value =
            open.picked === undefined
              ? open.first
              : open.picked.disabled
                ? undefined
                : open.picked.value;
          if (open.required && (placeholder || (value ?? '') === '')) blocked.push(name);
          if (value !== undefined) put(name, value);
        });
      },
    })
    .on('option', {
      element(el) {
        if (select === undefined) return;
        const value = decoded(el.getAttribute('value') ?? '');
        const disabled = el.hasAttribute('disabled');
        const at = select.options;
        select.options += 1;
        if (!disabled) select.first ??= value;
        // The LAST option marked `selected` wins, as in the parser.
        if (el.hasAttribute('selected')) select.picked = { value, disabled, at };
      },
    })
    .on('textarea', {
      element(el) {
        const name = el.getAttribute('name');
        area = '';
        if (!inForm || name === null || el.hasAttribute('disabled')) return;
        const required = el.hasAttribute('required');
        el.onEndTag(() => {
          // The parser drops exactly one line break after the opening tag.
          const value = decoded(area).replace(/^(\r\n|\r|\n)/, '');
          if (required && value === '') blocked.push(name);
          put(name, value);
        });
      },
      text(chunk) {
        area += chunk.text;
      },
    })
    .transform(new Response(html))
    .text();
  return { entries, blocked };
}
