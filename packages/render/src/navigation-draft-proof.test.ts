// The rule of `navigation-draft.ts`: text lost is a nuisance, text in the wrong row is damage. What
// proves that a form is the one typed into, and a form left without being sent, whose text is given
// back under the same proof. In a real Chrome: `client-navigation-submit.e2e.test.ts`.
import { describe, expect, test } from 'bun:test';
import { type FakeForm, h } from './navigation-dom-fixture';
import {
  bodyOf,
  type Control,
  control,
  fieldOf,
  form,
  pagesOf,
  show,
  tabStorage,
} from './navigation-draft-fixture';

// The rule of this file: text lost is a nuisance, text in the wrong row is damage. Every case is one
// form typed into and left, and what the server renders at an address afterwards.
describe('the form cannot be shown to be the same one: the text is dropped', () => {
  const row = (
    id: string,
    name: string,
    more: Control[] = [],
    attrs: Record<string, string> = {},
  ) =>
    h('form', { id: 'edit', action: '/api/save', ...attrs }, [
      control('input', 'id', 'hidden', { value: id }),
      control('input', 'name', 'text', { value: name, defaultValue: name }),
      control('input', 'note', 'text'),
      ...more,
    ]) as FakeForm;
  const typedInto = (one: FakeForm, name = 'typed'): FakeForm => {
    fieldOf(one, 'name').value = name;
    return one;
  };
  const EDIT = 'https://app.test/edit?id=1';
  /** What `next` shows at `url` once `left` was typed into at `EDIT`, and what is still kept. */
  const then = (left: FakeForm, next: FakeForm[], url = EDIT) => {
    const storage = tabStorage();
    show(storage, [left]).keep(left, EDIT);
    show(storage, next).restore(url);
    return [next.map((one) => fieldOf(one, 'name').value), pagesOf(storage).length];
  };

  test('the same row, for contrast: given back, and nothing left behind', () => {
    expect(then(typedInto(row('1', 'Ada')), [row('1', 'Ada')])).toEqual([['typed'], 0]);
  });

  test('another row at the same path: its own query, its own text', () => {
    expect(
      then(typedInto(row('1', 'Ada')), [row('2', 'Bob')], 'https://app.test/edit?id=2'),
    ).toEqual([['Bob'], 1]);
    // One that names no row in the page at all, only in the address.
    expect(then(typedInto(row('', 'Ada')), [row('', 'Ada')], 'https://app.test/edit?id=2')).toEqual(
      [['Ada'], 1],
    );
  });

  test.each<[string, FakeForm]>([
    ['another row at the same address: a queue’s next one', row('2', 'Ada')],
    ['a row only what it shows tells apart', row('1', 'Bob')],
    [
      'a colleague changed a field nobody touched',
      (() => {
        const one = row('1', 'Ada');
        Object.assign(fieldOf(one, 'note'), { value: 'urgent', defaultValue: 'urgent' });
        return one;
      })(),
    ],
    ['a field more', row('1', 'Ada', [control('input', 'extra', 'text')])],
    [
      'a field of another kind',
      (() => {
        const one = row('1', 'Ada');
        one.querySelector('[name="note"]')?.setAttribute('type', 'number');
        return one;
      })(),
    ],
    [
      'a field nobody can use now',
      (() => {
        const one = row('1', 'Ada');
        Object.assign(fieldOf(one, 'note'), { disabled: true });
        return one;
      })(),
    ],
    [
      'the field is locked now',
      (() => {
        const one = row('1', 'Ada');
        Object.assign(fieldOf(one, 'name'), { readOnly: true });
        return one;
      })(),
    ],
  ])('%s', (_name, next) => {
    const shown = fieldOf(next, 'name').value;
    expect(then(typedInto(row('1', 'Ada')), [next])).toEqual([[shown], 0]);
  });

  test('a menu that offers something else now is another form', () => {
    const menu = (values: string[]) =>
      Object.assign(control('select', 'status', 'select-one'), {
        options: values.map((value) => ({ value, selected: false, defaultSelected: false })),
      });
    const of = (values: string[]) => row('1', 'Ada', [menu(values)]);
    expect(then(typedInto(of(['open', 'shut'])), [of(['open', 'shut'])])).toEqual([['typed'], 0]);
    expect(then(typedInto(of(['open', 'shut'])), [of(['open', 'gone'])])).toEqual([['Ada'], 0]);
  });

  test('two forms nothing tells apart: neither, and none is kept for one of them', () => {
    const twins = () => [row('1', 'Ada'), row('1', 'Ada')];
    expect(then(typedInto(row('1', 'Ada')), twins())).toEqual([['Ada', 'Ada'], 0]);
    const storage = tabStorage();
    const [left, twin] = twins() as [FakeForm, FakeForm];
    show(storage, [typedInto(left), twin]).keep(left, EDIT);
    expect(pagesOf(storage)).toHaveLength(0);
  });

  test('the server already shows what was typed (`native.echo`): the rest comes back with it', () => {
    const left = typedInto(row('1', 'Ada'));
    fieldOf(left, 'note').value = 'long';
    const next = row('1', 'typed');
    then(left, [next]);
    expect([fieldOf(next, 'name').value, fieldOf(next, 'note').value]).toEqual(['typed', 'long']);
  });

  test('sent again without a word in it: the older text does not come back later', () => {
    const storage = tabStorage();
    const left = typedInto(row('1', 'Ada'));
    const page = show(storage, [left]);
    page.keep(left, EDIT);
    fieldOf(left, 'name').value = 'Ada';
    page.keep(left, EDIT);
    expect(pagesOf(storage)).toHaveLength(0);
  });

  test('an island draws its own form: nothing of it is kept, sent or not', () => {
    const storage = tabStorage();
    const left = typedInto(row('1', 'Ada'));
    show(storage, [h('div', { 'data-x-island': 'i1' }, [left]) as FakeForm]).keep(left, EDIT);
    expect(pagesOf(storage)).toHaveLength(0);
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

  test('only what was typed: a field left as it was is not written', () => {
    const next = form('7');
    const heard: string[] = [];
    fieldOf(next, 'body').addEventListener('input', () => heard.push('body'));
    fieldOf(next, 'urgent').addEventListener('input', () => heard.push('urgent'));
    const left = form('7');
    fieldOf(left, 'urgent').checked = true;
    reopened(left, next);
    expect([fieldOf(next, 'urgent').checked, heard]).toEqual([true, ['urgent']]);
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

  /** A modal of two forms, the first being sent, and whose text is kept once it closes. */
  const beside = (sent: FakeForm, left: FakeForm, submit: boolean) => {
    const storage = tabStorage();
    const page = show(storage, [left, sent]);
    if (submit) page.keep(sent);
    sent.setAttribute('aria-busy', 'true');
    page.hold();
    return Object.values(storage).map((draft) => JSON.parse(draft).fields[0][1]);
  };
  test('a form being sent takes no other form’s text with it', () => {
    const save = form('7', '', { action: '/api/close' });
    expect(beside(save, form('7', 'half a thought'), true)).toEqual(['half a thought']);
  });

  test('the text being sent is the one kept, while its answer is out', () => {
    const sent = form('7', 'sent', { action: '/api/reply' });
    expect(beside(sent, form('7', 'half a thought'), true)).toEqual(['sent']);
  });

  const select = (
    options: [selected: boolean, byDefault: boolean, disabled?: boolean][],
    multiple = false,
  ) =>
    Object.assign(control('select', 'to', multiple ? 'select-multiple' : 'select-one'), {
      multiple,
      value: 'v',
      options: options.map(([selected, defaultSelected, disabled], at) => ({
        value: `o${at}`,
        selected,
        defaultSelected,
        disabled,
      })),
    });
  test.each<[string, Control, boolean]>([
    [
      'the first option, which nobody picked',
      select([
        [true, false],
        [false, false],
      ]),
      false,
    ],
    [
      'the first option that can be picked, after a heading that cannot',
      select([
        [false, false, true],
        [true, false],
      ]),
      false,
    ],
    [
      'the last of two the server marked, as the browser shows it',
      select([
        [false, true],
        [true, true],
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
