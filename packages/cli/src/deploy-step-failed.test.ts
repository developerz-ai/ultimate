// The finding of a failed deploy step: a missing image is a build to run, one a registry will not
// show a login, anything else a rerun.

import { describe, expect, test } from 'bun:test';
import { stepFailed } from './deploy-step-failed';

const failed = (output: string, image = 'ultimate-app:dev') =>
  stepFailed({ role: 'migrate', code: 1, output, note: '', image, line: 'IMAGE=x docker compose' });

describe('unit · a failed deploy step', () => {
  // `x env init --production` names `ultimate-app:dev`: the first deploy of an app that built nothing.
  test.each([
    "Error response from daemon: pull access denied for ultimate-app, repository does not exist or may require 'docker login'",
    'Error response from daemon: manifest for ultimate-app:dev not found: manifest unknown: manifest unknown',
    'failed to resolve reference "docker.io/library/ultimate-app:dev": pull access denied, repository does not exist or may require authorization',
    'Error response from daemon: No such image: ultimate-app:dev',
  ])('no such image: %s', (output) => {
    const finding = failed(output);
    expect(finding.fix).toStartWith('x build --target docker --tag ultimate-app:dev   #');
    expect(finding.cause).toBe(`role "migrate" step exited 1: ${output}`);
  });

  // Docker's words are the same as above; the reference says there is a registry to ask.
  test.each([
    ['ghcr.io/acme/app:1', 'docker login ghcr.io'],
    ['localhost:5000/app:1', 'docker login localhost:5000'],
    ['acme/app:1', 'docker login'],
  ])('a pull a registry denies: %s', (image, login) => {
    const { fix } = failed(
      `Error response from daemon: pull access denied for ${image}, repository does not exist or may require 'docker login'`,
      image,
    );
    expect(fix).toStartWith(`${login}   #`);
    expect(fix).toEndWith(`x build --target docker --tag ${image}`);
  });

  test.each([
    '',
    'X_DB_UNAVAILABLE: connection refused',
    'Error response from daemon: Get "https://ghcr.io/v2/": dial tcp: lookup ghcr.io: no such host',
    'no space left on device',
    // Another image of the step's: building this app's own makes none of them.
    'Error response from daemon: manifest for repo/app:9 not found: manifest unknown: manifest unknown',
    'Error response from daemon: No such image: my-ultimate-app:dev',
    'Error response from daemon: No such image: ultimate-app-sidecar:dev',
    "Error response from daemon: pull access denied for postgres-custom, repository does not exist or may require 'docker login'",
    // A step's own words, not Docker's.
    'migration failed: source repository does not exist',
    'seed failed: there is no such image',
  ])('anything else is the command to run again: %s', (output) => {
    expect(failed(output).fix).toBe(
      'IMAGE=x docker compose   # run it directly to see the full output',
    );
  });

  // A sidecar the compose file pins to another release of the same repository.
  test.each([
    ['repo/app:1', 'No such image: repo/app:2', false],
    ['repo/app:1', 'No such image: repo/app:1', true],
    ['repo/app:1', 'No such image: repo/app:1.2', false],
    ['repo/app:1', 'pull access denied for repo/app, repository does not exist', true],
    ['repo/app:1', 'manifest for repo/app@sha256:0a1b not found', false],
    ['repo/app@sha256:0a1b', 'manifest for repo/app@sha256:0a1b not found', true],
    ['repo/app:1@sha256:0a1b', 'No such image: repo/app:1@sha256:0a1b', true],
    ['repo/app', 'No such image: repo/app:latest', true],
    ['localhost:5000/app:1', 'No such image: localhost:5000/app:1', true],
    ['localhost:5000/app:1', 'No such image: localhost:5000/app:2', false],
    // The same name further down another registry's or another owner's path is another image.
    ['repo/app:1', 'No such image: ghcr.io/team/repo/app:1', false],
    ['repo/app:1', 'No such image: ghcr.io/repo/app:1', false],
    ['repo/app:1', 'No such image: docker.io/team/repo/app:1', false],
    ['app:1', 'No such image: docker.io/acme/app:1', false],
    ['app:1', 'No such image: acme/app:1', false],
    // Docker Hub is the registry of a name without one, and Docker may spell it out.
    ['repo/app:1', 'No such image: docker.io/repo/app:1', true],
    ['app:1', 'No such image: docker.io/library/app:1', true],
    ['ghcr.io/team/app:1', 'No such image: ghcr.io/team/app:1', true],
    // A name with a registry of its own is under no other one.
    ['ghcr.io/team/app:1', 'No such image: docker.io/ghcr.io/team/app:1', false],
    ['localhost/app:1', 'No such image: docker.io/localhost/app:1', false],
  ])('%s is the image of "%s": %p', (image, output, ours) => {
    const built = image.split('@')[0];
    expect(failed(output, image).fix.includes(`x build --target docker --tag ${built}`)).toBe(ours);
  });

  // `docker build --tag repo/app@sha256:…`: "build tag cannot contain a digest".
  test.each([
    ['repo/app:1@sha256:0a1b', 'repo/app:1'],
    ['repo/app@sha256:0a1b', 'repo/app'],
    ['localhost:5000/app@sha256:0a1b', 'localhost:5000/app'],
  ])('a digest is never a tag to build: %s', (image, named) => {
    const gone = failed(`manifest for ${image} not found: manifest unknown`, image).fix;
    expect(gone).toBe(
      `x build --target docker --tag ${named}   # then x deploy --image ${named}; an image a registry holds: x deploy --image <its reference>`,
    );
    const denied = failed(`pull access denied for ${image}`, image).fix;
    expect(denied).toStartWith('docker login');
    expect(denied).toEndWith(
      `x build --target docker --tag ${named}, then x deploy --image ${named}`,
    );
  });

  test('an image reference is quoted for the shell that pastes it', () => {
    expect(failed('No such image: a b;rm', 'a b;rm').fix).toStartWith(
      "x build --target docker --tag 'a b;rm'",
    );
  });
});
