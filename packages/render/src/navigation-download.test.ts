// The client router meeting `@ultimat3/action`'s `native.download` answer: a form POST answered with
// a text attachment is saved from the bytes received, under its name, and never sent twice.
import { afterEach, expect, test } from 'bun:test';
import { contentDisposition } from '@ultimat3/http';
import { fire, page, stopRouter, tab } from './navigation-controller-fixture';
import { type FakeElement, type FakeForm, h, settle } from './navigation-dom-fixture';

afterEach(stopRouter);

const form = (attrs: Record<string, string>, fields: [string, string][]) => {
  const f = h('form', { id: 'f', ...attrs }) as FakeForm;
  f.fields = fields;
  return f;
};

// The answer `@ultimat3/action`'s `native.download` sends a form post: a text attachment named by
// http's one `contentDisposition` writer. Saved from the bytes received, the POST never re-sent.
test('a POST answered with a text attachment saves it under its name, from one POST', async () => {
  const saved: FakeElement[] = [];
  const { win, calls } = tab(
    {
      '/codes': () =>
        new Response('aaaa-1111\nbbbb-2222\n', {
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'content-disposition': contentDisposition('códigos de recuperación.txt'),
            'cache-control': 'no-store',
          },
        }),
    },
    page('A', {}, [form({ method: 'post', action: '/codes' }, [['label', 'phone']])]),
  );
  const make = win.document.createElement.bind(win.document);
  win.document.createElement = (tag: string) => {
    const made = make(tag);
    saved.push(made);
    return made;
  };
  const blobs: Blob[] = [];
  const objectUrl = URL.createObjectURL;
  URL.createObjectURL = (blob: Blob) => {
    blobs.push(blob);
    return objectUrl(blob);
  };
  try {
    fire(win, 'submit', win.document.getElementById('f'), { submitter: null });
    await settle();
  } finally {
    URL.createObjectURL = objectUrl;
  }
  expect(calls).toEqual(['POST /codes soft']);
  const link = saved.find((made) => made.tagName === 'A');
  expect(link?.getAttribute('download')).toBe('códigos de recuperación.txt');
  expect(link?.clicks).toBe(1);
  expect(String(link?.getAttribute('href'))).toStartWith('blob:');
  expect(blobs).toHaveLength(1);
  expect(await blobs[0]?.text()).toBe('aaaa-1111\nbbbb-2222\n');
  expect(win.assigned).toEqual([]);
});
