// A clock that is set back: what was stamped before that is from the future, and how old it is nobody
// knows. It was the answer until the clock had come as far again.

import { expect, test } from 'bun:test';
import {
  everyTestDeployed,
  MINUTE,
  post,
  routesOf,
  STALE,
  turns,
} from './render-isr-rules-fixture';

const world = everyTestDeployed();
const HOUR = 60 * MINUTE;

test('a failure remembered for a second is not the answer for an hour', async () => {
  const pod = world().pod();
  world().at.upstream = () => 'answers 503';
  expect((await world().now(pod, '/blog/a')).status).toBe(503);
  world().setClock(-HOUR);
  world().at.upstream = () => 'well';
  expect(await world().now(pod, '/blog/a')).toMatchObject({ saw: 'miss', status: 200 });
});

test('a page with a ttl is renewed, and answered meanwhile', async () => {
  const pod = world().pod();
  await world().now(pod, '/blog/a');
  world().setClock(-HOUR);
  world().at.rows = 'v2';
  expect(await world().now(pod, '/blog/a')).toMatchObject({ saw: 'stale', html: 'one v1' });
  await turns();
  expect(await world().now(pod, '/blog/a')).toMatchObject({ saw: 'hit', html: 'one v2' });
});

test.each([
  ['half a minute ahead, by the clock of another process', STALE, MINUTE / 2],
  ['on a tag alone, which no clock ends', { tags: [post] }, HOUR],
])('a page %s is a hit', async (_what, how, backMs) => {
  routesOf(how);
  const pod = world().pod();
  await world().now(pod, '/blog/a');
  world().setClock(-backMs);
  expect((await world().now(pod, '/blog/a')).saw).toBe('hit');
});
