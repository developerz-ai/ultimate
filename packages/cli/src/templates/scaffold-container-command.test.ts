// What the scaffolded image runs when a host gives it a command of its own. A platform that keeps an
// image's ENTRYPOINT hands it the release command as arguments. The server reads none, so
// `env ROLE=migrate bun apps/web/server.ts` served ROLE=web, never exited and migrated nothing.

import { expect, test } from 'bun:test';
import { names } from './naming';
import { containerFiles } from './scaffold-container';

test('the server is the image’s CMD, so a release command replaces it on every platform', () => {
  const dockerfile = containerFiles(names('acme')).find(
    (file) => file.path === 'docker/Dockerfile',
  );
  const instructions = String(dockerfile?.contents)
    .split('\n')
    .filter((line) => /^(?:CMD|ENTRYPOINT)\b/.test(line));
  expect(instructions).toEqual(['CMD ["bun", "apps/web/server.ts"]']);
});
