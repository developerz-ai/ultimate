// A modal route opened as a whole page (a link in an email), and where its form leads: to another modal
// route, with no page to stand over but the form that was just sent.

import { afterEach, expect, test } from 'bun:test';
import { click, fire, stopRouter, tab } from './navigation-controller-fixture';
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

const routes = ['/a', '/tickets/:id'];
const MODALS = JSON.stringify({ routes, close: 'Close', loading: 'Loading' });

const modalRoute = (title: string, body: FakeElement[] = []) =>
  new FakeDocument(
    routerHead(title, [
      h('meta', { name: 'ultimate-presentation', content: 'modal' }),
      h('meta', { name: 'ultimate-modals', content: MODALS }),
    ]),
    [h('main', {}, [h('h1', {}, title), ...body])],
  );

/** The form of a new ticket as the page `/a`, a link beside it, and a server that takes the ticket. */
const formPage = (first = '/tickets/7') => {
  const form = h('form', { id: 'create', method: 'post', action: '/create' }) as FakeForm;
  form.fields = [['body', 'help']];
  const reply = h('form', { id: 'reply', method: 'post', action: '/reply' }) as FakeForm;
  /** Whether a dialog stood over the page as its next one was asked for. */
  const framed: boolean[] = [];
  const shown = tab(
    {
      '/create': () =>
        new Response(null, { status: 204, headers: { 'x-ultimate-location': first } }),
      '/tickets/latest': () => {
        framed.push(shown.doc.querySelector('dialog') !== null);
        return new Response(null, {
          status: 204,
          headers: { 'x-ultimate-location': '/tickets/7' },
        });
      },
      '/tickets/7': () => {
        framed.push(shown.doc.querySelector('dialog') !== null);
        return htmlAnswer('modal:7', modalRoute('Ticket 7', [reply]));
      },
      '/tickets/8': () => htmlAnswer('modal:8', modalRoute('Ticket 8')),
      '/reply': () =>
        new Response(null, { status: 204, headers: { 'x-ultimate-location': '/tickets/8' } }),
    },
    modalRoute('New ticket', [form, h('a', { id: 'to-7', href: '/tickets/7' }, 'the last one')]),
  );
  return { ...shown, form, framed };
};

test('its answer is the page, in the place of the spent form, with no dialog on the way', async () => {
  const { win, doc, form, framed } = formPage();
  fire(win, 'submit', form, { submitter: null });
  await settle();
  expect(framed).toEqual([false]);
  expect(doc.querySelector('dialog')).toBeNull();
  expect(doc.querySelector('h1')?.textContent).toBe('Ticket 7');
  expect(doc.getElementById('create')).toBeNull();
  // At its own address, and Back leads to the form's, as after any form.
  expect(win.location.href).toBe('https://app.test/tickets/7');
  expect(win.entries).toHaveLength(2);
});

test('however many redirects lead there', async () => {
  const { win, doc, form, framed, calls } = formPage('/tickets/latest');
  fire(win, 'submit', form, { submitter: null });
  await settle();
  expect(calls).toEqual(['POST /create soft', 'GET /tickets/latest soft', 'GET /tickets/7 soft']);
  expect(framed).toEqual([false, false]);
  expect(doc.querySelector('dialog')).toBeNull();
  expect(doc.querySelector('h1')?.textContent).toBe('Ticket 7');
  expect(win.location.href).toBe('https://app.test/tickets/7');
});

test('a link on that page opens its dialog over it, at once', async () => {
  const { win, doc, framed } = formPage();
  click(win, 'to-7');
  await settle();
  expect(framed).toEqual([true]);
  // The fake DOM supports simple selectors, not descendant combinators.
  const dialog = doc.querySelector('dialog');
  expect(dialog?.querySelectorAll('h1').map((heading) => heading.textContent)).toEqual([
    'Ticket 7',
  ]);
  expect(win.location.href).toBe('https://app.test/a#/tickets/7');
});

test('a form inside that dialog leads on in the dialog, and the page beneath stays', async () => {
  const { win, doc, form } = formPage();
  click(win, 'to-7');
  await settle();
  const dialog = doc.querySelector('dialog');
  fire(win, 'submit', doc.getElementById('reply'), { submitter: null });
  await settle();
  expect(doc.querySelector('dialog')).toBe(dialog);
  expect(dialog?.open).toBe(true);
  expect(dialog?.querySelectorAll('h1').map((heading) => heading.textContent)).toEqual([
    'Ticket 8',
  ]);
  const page = doc.querySelector('main');
  expect(page?.querySelector('h1')?.textContent).toBe('New ticket');
  expect(page?.querySelector('form[id="create"]')).toBe(form);
  expect(win.location.href).toBe('https://app.test/a#/tickets/8');
});
