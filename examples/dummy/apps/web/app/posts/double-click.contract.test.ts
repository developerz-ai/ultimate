/**
 * contract — a double click on Publish, with no script on the page: the browser sends the form twice
 * and shows the answer to the second. The page's form key (`useFormKey`, `[id]/page.tsx`) makes the
 * two one submission, so subscribers are mailed once and the member lands on the published post.
 */

import { toRoute, useActionAnswer, useFormKey } from '@ultimat3/action';
import { FORM_KEY_FIELD } from '@ultimat3/core/page';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { expect, test } from '@ultimat3/testing';
import { publishPost } from './actions/publish-post';
import { notifySubscribers } from './jobs/notify-subscribers';

test('a double click on Publish publishes once, and lands on the post', async ({
  seed,
  actorFor,
  runJobs,
}) => {
  const { draft, author } = await seed('dev').pick({
    draft: 'post:draft-money',
    author: 'member:bruno',
  });
  const server = httpServer({
    routes: [
      toRoute(publishPost),
      {
        method: 'GET',
        path: '/posts/:id',
        meta: { name: 'post', auth: 'required' },
        handler: () => Response.json({ key: useFormKey(), answer: useActionAnswer(publishPost) }),
      },
    ],
    config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
    hooks: { authenticate: () => actorFor(author) },
  });
  const rendered = await server.fetch(new Request(`http://dev.test/posts/${draft.id}`));
  const { key } = (await rendered.json()) as { readonly key: string };
  const click = () =>
    server.fetch(
      new Request(`http://dev.test/api/posts/${draft.id}/publish`, {
        method: 'POST',
        headers: {
          accept: 'text/html',
          origin: 'http://dev.test',
          referer: `http://dev.test/posts/${draft.id}`,
        },
        body: new URLSearchParams({
          postId: draft.id,
          orgId: draft.orgId,
          [FORM_KEY_FIELD]: key,
        }),
      }),
    );

  const [first, second] = await Promise.all([click(), click()]);

  expect(await runJobs.depth(notifySubscribers)).toBe(1);
  const landed = second.headers.get('location');
  expect(landed).toStartWith(`/posts/${draft.id}?`);
  expect(landed).toBe(first.headers.get('location'));
  // What the browser does next: the page reads a success, never the refusal of a second publish.
  const page = await server.fetch(
    new Request(`http://dev.test${landed}`, {
      headers: {
        cookie: second.headers
          .getSetCookie()
          .map((line) => line.split(';')[0])
          .join('; '),
      },
    }),
  );
  expect(await page.json()).toMatchObject({
    answer: { action: 'publishPost', outcome: 'success', repeated: true },
  });
});
