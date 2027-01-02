// The next page inside a modal that is open: where it starts, and who hears that it came. The modal
// itself is `navigation-modal.test.ts`'s, over the same fake DOM.
import { afterEach, describe, expect, test } from 'bun:test';
import { click, fire, page, stopRouter, tab } from './navigation-controller-fixture';
import {
  FakeDocument,
  type FakeElement,
  type FakeForm,
  h,
  htmlAnswer,
  routerHead,
  settle,
} from './navigation-dom-fixture';

afterEach(stopRouter);

/** A page of a list, as a modal route answers it: a way on, a way to another route, a form. */
const listed = (title: string) => {
  const form = h('form', { id: 'pick', method: 'post' }) as FakeForm;
  form.fields = [['id', '7']];
  return new FakeDocument(
    routerHead(title, [h('meta', { name: 'ultimate-presentation', content: 'modal' })]),
    [
      h('main', {}, [
        h('h1', {}, title),
        h('a', { id: 'next', href: '?page=2' }, 'next'),
        h('a', { id: 'other', href: '/m/other' }, 'other'),
        h('a', { id: 'away', href: '/b' }, 'away'),
        form,
      ]),
    ],
  );
};

/** The modal open at `/m`, scrolled as far as the link that leads on. */
async function opened() {
  const { win, doc } = tab(
    {
      '/m': (init) =>
        init?.method === 'POST'
          ? htmlAnswer('modal:M', listed('Ways'), { status: 422 })
          : htmlAnswer('modal:M', listed('Ways')),
      '/m/other': () => htmlAnswer('modal:O', listed('Other ways')),
      '/b': () => htmlAnswer('page:B', page('B')),
    },
    page('A', {}, [h('a', { id: 'to-m', href: '/m' }, 'm')]),
  );
  click(win, 'to-m');
  await settle();
  const dialog = doc.querySelector('dialog') as FakeElement & { scrollTop: number };
  const said = () => doc.querySelectorAll('[aria-live]').map((one) => one.textContent ?? '');
  // The focus went into the dialog, which says its own name.
  expect(said()).toEqual(['']);
  dialog.scrollTop = 400;
  return { win, doc, dialog, said };
}

describe('the next page inside a modal', () => {
  test.each([
    ['next', 'Ways'],
    ['other', 'Other ways'],
  ])('by the link "%s": it starts at its top, and its title is read out', async (link, title) => {
    const { win, dialog, said } = await opened();
    click(win, link);
    await settle();
    expect({ said: said(), top: dialog.scrollTop }).toEqual({ said: [title], top: 0 });
    // Inside: what stands beside a modal is out of a screen reader's reach.
    expect(dialog.querySelector('[aria-live]')).not.toBeNull();
    // The page beneath has the region back with the next page it shows.
    click(win, 'away');
    await settle();
    expect(said()).toEqual(['B']);
  });

  test('a refused form is no next page: it stays where it is read, and nothing is said', async () => {
    const { win, doc, dialog, said } = await opened();
    fire(win, 'submit', doc.getElementById('pick'), { submitter: null });
    await settle();
    expect({ said: said(), top: dialog.scrollTop }).toEqual({ said: [''], top: 400 });
  });
});
