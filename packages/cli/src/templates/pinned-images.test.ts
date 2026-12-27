// Every image a new app's compose files start is named by its tag and that tag's digest. By tag alone
// it is whatever the registry serves that day, and CI cannot ask a mirror for it: two runs of
// `scaffold-smoke` were red at Docker Hub's limit for anonymous pulls (December 2026).

import { describe, expect, test } from 'bun:test';
import { planNewApp } from '../cmd-new';
import { NEW_SHAPES } from '../new-shapes';
import { NATS_IMAGE, POSTGRES_IMAGE, REDIS_IMAGE, S3_GATEWAY_IMAGE } from './pinned-images';

const COMPOSE_FILE = /docker-compose[^/]*\.ya?ml$/;
const PINNED = /^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/;

/** `service: image` for each service that names one the registry decides about. */
function unpinned(compose: string): readonly string[] {
  const { services = {} } = Bun.YAML.parse(compose) as {
    services?: Readonly<Record<string, { readonly image?: string }>>;
  };
  return Object.entries(services).flatMap(([service, { image }]) =>
    // `${IMAGE:-…}` is the app's own image, built from this repository.
    image === undefined || image.startsWith('${') || PINNED.test(image)
      ? []
      : [`${service}: ${image}`],
  );
}

describe('unit · the images a new app starts', () => {
  test('a service by tag alone, or by digest alone, is named', () => {
    expect(
      unpinned(
        `services:\n  a:\n    image: redis:8\n  b:\n    image: ${REDIS_IMAGE}\n  c:\n    image: redis@${REDIS_IMAGE.split('@')[1]}\n  d:\n    build: .\n`,
      ),
    ).toEqual(['a: redis:8', `c: redis@${REDIS_IMAGE.split('@')[1]}`]);
  });

  const apps = [
    { name: 'shop', example: true },
    { name: 'shop', example: false },
    ...NEW_SHAPES.map((shape) => ({ name: 'shop', example: true, shape })),
  ];
  for (const app of apps) {
    const named = 'shape' in app ? `--shape ${app.shape}` : app.example ? 'the default' : 'bare';
    test(`x new, ${named}: every service of every compose file has a tag and its digest`, () => {
      const files = planNewApp(app).filter(({ path }) => COMPOSE_FILE.test(path));
      expect(files.map(({ path }) => path).sort()).toEqual([
        'docker/docker-compose.dev.yml',
        'docker/docker-compose.prod.yml',
        'docker/docker-compose.test.yml',
      ]);
      const wrong = files.map(({ path, contents }) => [path, unpinned(String(contents))]);
      expect(wrong).toEqual(files.map(({ path }) => [path, []]));
      const started = files.map(({ contents }) => String(contents)).join('\n');
      for (const image of [POSTGRES_IMAGE, REDIS_IMAGE, NATS_IMAGE, S3_GATEWAY_IMAGE])
        expect(started).toContain(`image: ${image}\n`);
    });
  }
});
