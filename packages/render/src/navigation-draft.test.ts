// What a person typed, kept until the server took it: which answers keep it, which form gets it
// back, and what is never kept at all. Real controls and real page loads are
// `packages/cli/e2e/client-navigation-submit.e2e.test.ts`'s.
import { describe, expect, test } from 'bun:test';
import { ACTION_ANSWER_PARAM } from '@ultimat3/core/page';
import { shadowed } from './navigation-controller-fixture';
import { type FakeElement, type FakeForm, h } from './navigation-dom-fixture';
import {
  AT,
  bodyOf,
  control,
  fieldOf,
  form,
  pagesOf,
  show,
  tabStorage,
} from './navigation-draft-fixture';
import type { Answer } from './navigation-fetch';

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
      'the sign-in wall, whatever page it leads back to',
      { location: 'https://app.test/signin?next=%2Ffeed', refused: true },
      true,
    ],
    ['taken: a redirect', { location: AT }, false],
    [
      'taken: a redirect that comes back here in the end',
      { location: 'https://app.test/pay?next=%2Fmessages%2F7%3Ftab%3Dall' },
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

  test.each(['elements', 'id', 'action'])('a form with a field named `%s` is any other', (name) => {
    const next = shadowed(form('7'), name);
    after([shadowed(form('7', 'typed'), name)], [next]);
    const body = next.querySelector('textarea') as unknown as { value: string };
    expect(body.value).toBe('typed');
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

  test('typed before anybody signed in: whoever signs in next is not known to have typed it', () => {
    const storage = tabStorage();
    const sent = form('7', 'typed');
    show(storage, [sent], '').keep(sent);
    const next = form('7');
    show(storage, [next], 'member:1').restore();
    expect(bodyOf(next)).toBe('');
    expect(pagesOf(storage)).toHaveLength(0);
  });

  test('a page that cannot say whose it is keeps nothing and gives nothing back', () => {
    const storage = tabStorage();
    const sent = form('7', 'typed');
    show(storage, [sent], null).keep(sent);
    show(storage, [sent], null).hold();
    expect(pagesOf(storage)).toHaveLength(0);
  });

  test('a page for nobody at that address — offline, a sign-in wall: it waits for the form', () => {
    for (const scope of [null, '']) {
      const next = form('7');
      const { storage } = after([form('7', 'typed')], [next], AT, scope);
      expect(bodyOf(next)).toBe('');
      expect(pagesOf(storage)).toHaveLength(1);
    }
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
    // The parameter `@ultimat3/action` puts on the redirect: another answer, the same page.
    page.doc.baseURI = `${AT}&${ACTION_ANSWER_PARAM}=abcdefghijkl`;
    // And a fragment names a place on the page, not another page.
    page.restore(`${page.doc.baseURI}#end`);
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
    // By place: the row, the password, then the box and the tick.
    expect(JSON.parse(draft ?? '{}').fields).toEqual([
      [2, 'typed', ''],
      [3, true, false],
    ]);
    for (const secret of [
      'row-value',
      'hunter2',
      '4242',
      '123456',
      'swordfish',
      'private',
      'me.jpg',
    ]) {
      expect(draft).not.toContain(secret);
    }
  });

  test('a form marked off, but for a field of it marked otherwise', () => {
    const fields = (attrs: Record<string, string>, autocomplete = ''): unknown => {
      const storage = tabStorage();
      const sent = form('7', 'typed', attrs);
      fieldOf(sent, 'body').autocomplete = autocomplete;
      show(storage, [sent]).keep(sent);
      return JSON.parse(Object.values(storage)[0] ?? '{}').fields;
    };
    expect(fields({ autocomplete: 'off' })).toBeUndefined();
    expect(fields({ autocomplete: 'OFF' })).toBeUndefined();
    expect(fields({ autocomplete: 'off' }, 'on')).toEqual([[2, 'typed', '']]);
    expect(fields({ autocomplete: 'on' })).toHaveLength(2);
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
    storage[`x-draft:${AT}`] = '{not json';
    expect(() => show(storage, [sent]).restore()).not.toThrow();
  });

  test('nothing it meets reaches the page: a form it cannot read, a browser without what it calls', () => {
    // A field nobody names like this, in the place of the method every read of the form starts with.
    const odd = shadowed(form('7', 'typed'), 'getAttribute');
    const page = show(tabStorage(), [odd], 'member:1', 'words');
    expect(() => {
      page.keep(odd);
      page.answered({ status: 500 });
      page.hold();
      page.restore();
    }).not.toThrow();
    // Read or not, it is the form that was sent: the page says its text went nowhere.
    expect(page.unsent()).toBe(true);
  });
});
