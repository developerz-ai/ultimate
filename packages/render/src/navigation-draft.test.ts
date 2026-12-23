// What a person typed, kept until the server took it: which answers keep it, which form gets it
// back, and what is never kept at all. Real controls and real page loads are
// `packages/cli/e2e/client-navigation-submit.e2e.test.ts`'s.
import { describe, expect, test } from 'bun:test';
import {
  FakeDocument,
  type FakeElement,
  type FakeForm,
  fakeWindow,
  h,
  routerHead,
} from './navigation-dom-fixture';
import { drafts } from './navigation-draft';
import type { Answer } from './navigation-fetch';

const AT = 'https://app.test/messages/7?tab=all';

interface Field {
  value?: string;
  checked?: boolean;
  autocomplete?: string;
}
type Control = FakeElement & Required<Field> & { name: string };

const control = (tag: string, name: string, type: string, field: Field = {}): Control =>
  Object.assign(
    h(tag, { name, type }),
    { name, value: '', checked: false, autocomplete: '', defaultValue: '', defaultChecked: false },
    field,
  );

/** A form of a thread: its hidden row, a box, a password, a tick, and what the test adds. */
const form = (row: string, body = '', attrs: Record<string, string> = {}, more: Control[] = []) =>
  h('form', { action: '/api/send', ...attrs }, [
    control('input', 'row', 'hidden', { value: row }),
    control('input', 'secret', 'password', { value: 'hunter2' }),
    control('textarea', 'body', '', { value: body }),
    control('input', 'urgent', 'checkbox', { value: 'on', checked: body !== '' }),
    ...more,
  ]) as FakeForm;

/** One tab's storage, across every document it shows: its entries are its own keys, as a browser's. */
const tabStorage = () => {
  const held: Record<string, string> = Object.create({
    getItem: (key: string) => held[key] ?? null,
    setItem: (key: string, value: string) => {
      held[key] = value;
    },
    removeItem: (key: string) => {
      delete held[key];
    },
  });
  return held;
};
const pagesOf = (storage: Storage): string[] => Object.keys(storage);
type Storage = ReturnType<typeof tabStorage>;

/** The page on screen, holding `forms`, rendered for `scope`. */
const show = (
  storage: Storage | undefined,
  forms: FakeForm[],
  scope: string | null = 'member:1',
  words?: string,
) => {
  const meta = scope === null ? {} : { scope };
  const doc = new FakeDocument(
    routerHead(
      'T',
      words === undefined
        ? []
        : [h('meta', { name: 'ultimate-navigation-unsent', content: words })],
      meta,
    ),
    [h('main', {}, forms)],
  );
  const win = Object.assign(
    fakeWindow(doc, AT, () => Promise.reject(new TypeError('no fetch here'))),
    storage === undefined ? {} : { sessionStorage: storage },
  );
  const [keep, answered, restore, unsent, hold] = drafts(win as unknown as Window);
  return {
    doc,
    keep: (one: FakeForm, url = AT) => keep(one as unknown as HTMLFormElement, url),
    answered: (answer: Partial<Answer>) =>
      answered({ status: 204, refused: false, location: null, ...answer } as Answer),
    restore: (url = AT) => restore(url),
    unsent,
    hold: (url = AT) => hold(doc.body as unknown as Element, url),
  };
};
const fieldOf = (one: FakeForm, name: string): Control =>
  one.elements.find((el) => (el as Control).name === name) as Control;
const bodyOf = (one: FakeForm): string => fieldOf(one, 'body').value;

describe('which answer keeps the text', () => {
  const kept = (answer: Partial<Answer> | undefined): boolean => {
    const storage = tabStorage();
    const sent = form('7', 'typed');
    const page = show(storage, [sent]);
    page.keep(sent);
    if (answer !== undefined) page.answered(answer);
    return pagesOf(storage).length > 0;
  };
  test.each<[string, Partial<Answer> | undefined, boolean]>([
    ['none came: the network, or a page that closed', undefined, true],
    ['a refusal back to the form', { location: AT, refused: true }, true],
    ['a page saying it broke', { status: 500 }, true],
    ['a page saying no', { status: 422 }, true],
    [
      'the sign-in wall, back to this page',
      { location: 'https://app.test/signin?next=%2Fmessages%2F7%3Ftab%3Dall' },
      true,
    ],
    ['taken: a redirect', { location: AT }, false],
    [
      'taken: a redirect whose next is another page',
      { location: 'https://app.test/pay?next=%2Fdone' },
      false,
    ],
    ['taken: a page', { status: 200 }, false],
    ['taken: nothing to show', {}, false],
  ])('%s', (_name, answer, expected) => {
    expect(kept(answer)).toBe(expected);
  });

  test('a form with nothing to type keeps nothing, and drops nothing of another’s', () => {
    const storage = tabStorage();
    const sent = form('7', 'typed');
    const page = show(storage, [sent]);
    page.keep(sent);
    page.answered({ status: 500 });
    page.keep(h('form', { action: '/api/accept' }, [control('input', 'id', 'hidden')]) as FakeForm);
    page.answered({ location: AT });
    expect(pagesOf(storage)).toHaveLength(1);
  });
});

describe('which form gets it back', () => {
  /** `sent` typed into and refused, then `next` shown at `url` for `scope`. */
  const after = (sent: FakeForm[], next: FakeForm[], url = AT, scope?: string | null) => {
    const storage = tabStorage();
    const first = show(storage, sent);
    first.keep(sent[0] as FakeForm);
    const page = show(storage, next, scope);
    page.restore(url);
    return { doc: page.doc, storage };
  };

  test('the same form of the same page, focused, its listeners told — once', () => {
    const next = form('7');
    const heard: string[] = [];
    fieldOf(next, 'body').addEventListener('input', () => heard.push(bodyOf(next)));
    const { doc, storage } = after(
      [form('7', 'typed')],
      [form('7', '', { action: '/other' }), next],
    );
    expect([bodyOf(next), fieldOf(next, 'urgent').checked]).toEqual(['typed', true]);
    expect(heard).toEqual(['typed']);
    expect(doc.activeElement).toBe(fieldOf(next, 'body'));
    expect(pagesOf(storage)).toHaveLength(0);
  });

  test('the box the page says is wrong takes the focus over the first one', () => {
    const next = form('7');
    fieldOf(next, 'urgent').setAttribute('aria-invalid', 'true');
    const { doc } = after([form('7', 'typed')], [next]);
    expect(doc.activeElement).toBe(fieldOf(next, 'urgent'));
  });

  test('one form per row: the row it was typed for, wherever that row is now', () => {
    const rows = [form('5'), form('9'), form('7')];
    after([form('7', 'typed'), form('5'), form('9')], rows);
    expect(rows.map(bodyOf)).toEqual(['', '', 'typed']);
  });

  test('the row is gone: nobody else’s form gets its text', () => {
    const rows = [form('5'), form('9')];
    after([form('7', 'typed'), form('5'), form('9')], rows);
    expect(rows.map(bodyOf)).toEqual(['', '']);
  });

  test('another page: kept for the page it was typed on', () => {
    const next = form('8');
    const { storage } = after([form('7', 'typed')], [next], 'https://app.test/messages/8');
    expect(bodyOf(next)).toBe('');
    expect(pagesOf(storage)).toHaveLength(1);
  });

  test('another person in the same tab: neither shown nor kept', () => {
    const next = form('7');
    const { storage } = after([form('7', 'typed')], [next], AT, 'member:2');
    expect(bodyOf(next)).toBe('');
    expect(pagesOf(storage)).toHaveLength(0);
  });

  test('typed before signing in, and back signed in: still this person’s', () => {
    const storage = tabStorage();
    const sent = form('7', 'typed');
    show(storage, [sent], '').keep(sent);
    const next = form('7');
    show(storage, [next], 'member:1').restore();
    expect(bodyOf(next)).toBe('typed');
  });

  test('a page for nobody at that address — offline, a sign-in wall: it waits for the form', () => {
    const next = form('7');
    const { storage } = after([form('7', 'typed')], [next], AT, null);
    expect(bodyOf(next)).toBe('');
    expect(pagesOf(storage)).toHaveLength(1);
    // And a page without the form at all, for the same person.
    const other = after([form('7', 'typed')], [form('7', '', { action: '/else' })]);
    expect(pagesOf(other.storage)).toHaveLength(1);
  });

  test('a form posting to its own page is found whatever query the answer added', () => {
    const next = form('7', '', { action: '' });
    next.ownerDocument.baseURI = AT;
    const storage = tabStorage();
    const sent = form('7', 'typed', { action: '' });
    const first = show(storage, [sent]);
    first.doc.baseURI = AT;
    first.keep(sent);
    const page = show(storage, [next]);
    page.doc.baseURI = `${AT}&x_answer=abcdefghijkl`;
    page.restore(`${AT}&x_answer=abcdefghijkl`);
    expect(bodyOf(next)).toBe('typed');
  });
});

describe('the pages of one tab', () => {
  test('signing in between: the sign-in form’s own submission drops nobody’s text', () => {
    const storage = tabStorage();
    const sent = form('7', 'typed');
    const first = show(storage, [sent]);
    first.keep(sent);
    const signIn = h('form', { action: '/api/signin' }, [
      control('input', 'email', 'email', { value: 'a@b.test' }),
    ]) as FakeForm;
    const wall = show(storage, [signIn], '');
    wall.keep(signIn, 'https://app.test/signin');
    wall.answered({ location: AT });
    const next = form('7');
    show(storage, [next]).restore();
    expect(bodyOf(next)).toBe('typed');
  });

  test('somebody else’s page, any page: every text typed before them goes', () => {
    const storage = tabStorage();
    const sent = form('7', 'typed');
    show(storage, [sent]).keep(sent);
    show(storage, [], 'member:2').restore('https://app.test/feed');
    expect(pagesOf(storage)).toHaveLength(0);
  });
});

describe('a form the server never answered', () => {
  const lines = (one: FakeForm): FakeElement[] => one.querySelectorAll('[data-x-unsent]');

  test('says so at its end, in the page’s words, until it is sent again', () => {
    const sent = form('7', 'typed');
    const page = show(tabStorage(), [sent], 'member:1', 'It may not have been sent.');
    page.keep(sent);
    expect(page.unsent()).toBe(true);
    const [line] = lines(sent);
    expect([line?.textContent, line?.getAttribute('role'), line?.scrolledTo]).toEqual([
      'It may not have been sent.',
      'alert',
      1,
    ]);
    expect(sent.children.at(-1)).toBe(line as FakeElement);
    page.keep(sent);
    expect(lines(sent)).toEqual([]);
  });

  test('a document with no words for it, or a form that is gone: the router loads the page', () => {
    const sent = form('7', 'typed');
    const page = show(tabStorage(), [sent]);
    page.keep(sent);
    expect(page.unsent()).toBe(false);
    const gone = form('7', 'typed');
    const other = show(tabStorage(), [gone], 'member:1', 'words');
    other.keep(gone);
    gone.remove();
    expect(other.unsent()).toBe(false);
  });
});

describe('what is never kept', () => {
  test('a password, a hidden value, a file, a card, and what the form marks off', () => {
    const storage = tabStorage();
    const sent = form('row-value', 'typed', {}, [
      control('input', 'card', 'text', { value: '4242', autocomplete: 'section-pay cc-number' }),
      control('input', 'code', 'text', { value: '123456', autocomplete: 'one-time-code' }),
      control('input', 'shown', 'text', { value: 'swordfish', autocomplete: 'new-password' }),
      control('input', 'off', 'text', { value: 'private', autocomplete: 'off' }),
      control('input', 'photo', 'file', { value: 'C:\\fakepath\\me.jpg' }),
    ]);
    show(storage, [sent]).keep(sent);
    const [draft] = Object.values(storage);
    expect(JSON.parse(draft ?? '{}').fields).toEqual([
      ['body', 'typed'],
      ['urgent', true],
    ]);
  });

  test('a browser that denies storage, or holds something else there, only loses the text', () => {
    const sent = form('7', 'typed');
    const page = show(undefined, [sent]);
    expect(() => {
      page.keep(sent);
      page.answered({ location: AT });
      page.restore();
    }).not.toThrow();
    const storage = tabStorage();
    storage['x-draft:/messages/7'] = '{not json';
    expect(() => show(storage, [sent]).restore()).not.toThrow();
  });
});

// A modal has no page to go Back to: Escape, a press beside it or a reload took a half-written form
// away without a word, and it opened again empty.
describe('a form left without being sent', () => {
  /** The form left, and the same one as the server renders it when the modal opens again. */
  const reopened = (left: FakeForm, next = form('7')) => {
    const storage = tabStorage();
    show(storage, [left]).hold();
    show(storage, [next]).restore();
    return { storage, next };
  };

  test('gets its text back when it is shown again, never the password', () => {
    const { next, storage } = reopened(form('7', 'half a thought'));
    expect(bodyOf(next)).toBe('half a thought');
    expect(fieldOf(next, 'urgent').checked).toBe(true);
    expect(JSON.stringify(storage)).not.toContain('hunter2');
  });

  test('only what was typed: a field left as it was takes what the server says now', () => {
    const next = form('7');
    fieldOf(next, 'body').value = 'changed by a colleague';
    const left = form('7');
    fieldOf(left, 'urgent').checked = true;
    reopened(left, next);
    expect([bodyOf(next), fieldOf(next, 'urgent').checked]).toEqual([
      'changed by a colleague',
      true,
    ]);
  });

  test.each<[string, (left: FakeForm) => FakeForm]>([
    [
      'untouched',
      (left) => {
        fieldOf(left, 'body').value = '';
        fieldOf(left, 'urgent').checked = false;
        return left;
      },
    ],
    [
      'on its way to the server, which will say',
      (left) => {
        left.setAttribute('aria-busy', 'true');
        return left;
      },
    ],
    ['an island’s own, saved as the island likes', (left) => left],
  ])('nothing is kept of one %s', (name, prepare) => {
    const storage = tabStorage();
    const left = prepare(form('7', 'typed'));
    const shown = name.startsWith('an island')
      ? (h('div', { 'data-x-island': 'i1' }, [left]) as FakeForm)
      : left;
    show(storage, [shown]).hold();
    expect(pagesOf(storage)).toEqual([]);
  });

  const select = (options: [selected: boolean, byDefault: boolean][], multiple = false) =>
    Object.assign(control('select', 'to', multiple ? 'select-multiple' : 'select-one'), {
      multiple,
      value: 'v',
      options: options.map(([selected, defaultSelected], at) => ({
        value: `o${at}`,
        selected,
        defaultSelected,
      })),
    });
  test.each<[string, ReturnType<typeof select>, boolean]>([
    [
      'the first option, which nobody picked',
      select([
        [true, false],
        [false, false],
      ]),
      false,
    ],
    [
      'another option',
      select([
        [false, false],
        [true, false],
      ]),
      true,
    ],
    [
      'the option the server picked',
      select([
        [false, false],
        [true, true],
      ]),
      false,
    ],
    [
      'the first one instead of the server’s',
      select([
        [true, false],
        [false, true],
      ]),
      true,
    ],
  ])('a menu on %s', (_name, menu, kept) => {
    const storage = tabStorage();
    show(storage, [form('7', '', {}, [menu])]).hold();
    expect(pagesOf(storage)).toHaveLength(kept ? 1 : 0);
  });
});
