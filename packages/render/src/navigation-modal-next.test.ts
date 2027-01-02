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

/**
 * A page of a list, as a modal route answers it: a way on, a way to another route, and a form that
 * posts to the page it is on, one to the first page whatever page it is on. `said`: what came of it.
 */
const listed = (title: string, said = '') => {
  const form = h('form', { id: 'pick', method: 'post' }) as FakeForm;
  form.fields = [['id', '7']];
  const first = h('form', { id: 'pick-first', method: 'post', action: '/m' }) as FakeForm;
  first.fields = [['id', '7']];
  return new FakeDocument(
    routerHead(title, [h('meta', { name: 'ultimate-presentation', content: 'modal' })]),
    [
      h('main', {}, [
        h('h1', {}, title),
        h('p', { id: 'said' }, said),
        h('a', { id: 'next', href: '?page=2' }, 'next'),
        h('a', { id: 'other', href: '/m/other' }, 'other'),
        h('a', { id: 'away', href: '/b' }, 'away'),
        form,
        first,
      ]),
    ],
  );
};

/** The modal open at `/m`, scrolled as far as the link that leads on. `refused` answers its forms. */
async function opened(
  refused: () => Response = () => htmlAnswer('modal:M', listed('Ways', 'Taken'), { status: 422 }),
) {
  let came = '';
  const { win, doc } = tab(
    {
      '/m': (init) => {
        if (init?.method !== 'POST') return htmlAnswer('modal:M', listed('Ways', came));
        came = 'Taken';
        return refused();
      },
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

  test('the focus is at its top too, not on a control that may stand below the fold', async () => {
    const { win, doc, dialog } = await opened();
    doc.getElementById('next')?.focus();
    click(win, 'next');
    await settle();
    expect(doc.activeElement === dialog).toBe(true);
  });

  const sent = async (at: Awaited<ReturnType<typeof opened>>, id: string) => {
    at.dialog.scrollTop = 400;
    fire(at.win, 'submit', at.doc.getElementById(id), { submitter: null });
    await settle();
    return {
      shown: at.doc.getElementById('said')?.textContent,
      said: at.said(),
      top: at.dialog.scrollTop,
      hash: new URL(at.win.location.href).hash,
    };
  };

  test('a refused form is no next page: it stays where it is read, and nothing is said', async () => {
    expect(await sent(await opened(), 'pick')).toEqual({
      shown: 'Taken',
      said: [''],
      top: 400,
      hash: '#/m',
    });
  });

  test('nor is one refused at another address: it stands at the page of its form', async () => {
    const at = await opened();
    click(at.win, 'next');
    await settle();
    expect(await sent(at, 'pick-first')).toEqual({
      shown: 'Taken',
      // Of the page before the form was sent.
      said: ['Ways'],
      top: 400,
      hash: '#/m?page=2',
    });
  });

  test("nor is the page a form is sent back to, which differs by the answer's own id", async () => {
    const back = () =>
      new Response(null, { status: 204, headers: { 'x-ultimate-location': '/m?x_answer=k' } });
    expect(await sent(await opened(back), 'pick')).toEqual({
      shown: 'Taken',
      said: [''],
      top: 400,
      hash: '#/m?x_answer=k',
    });
  });
});
