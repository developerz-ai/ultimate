// Dependabot moves the image pins of a new app together with docker/'s and with the docs site's copy
// of the test stack, one pull request each. Reads the REAL .github/dependabot.yml and the pins.
// Split from `test-services-shape.test.ts` at the file-length ceiling.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const root = repoRoot();

describe('unit · test services · Dependabot moves the scaffold pin with docker/', () => {
  const composeEntry = async () => {
    const { updates } = Bun.YAML.parse(await Bun.file(`${root}/.github/dependabot.yml`).text()) as {
      readonly updates: readonly {
        readonly 'package-ecosystem': string;
        readonly directories?: readonly string[];
        readonly groups?: Readonly<Record<string, { readonly patterns?: readonly string[] }>>;
      }[];
    };
    const compose = updates.find((update) => update['package-ecosystem'] === 'docker-compose');
    return {
      directories: compose?.directories ?? [],
      grouped: Object.values(compose?.groups ?? {}).flatMap((group) => group.patterns ?? []),
    };
  };

  // was: "the docker-compose ecosystem watches both directories and groups the gateway"
  test('the docker-compose ecosystem watches docker/ and the pins, and groups the gateway', async () => {
    const { directories, grouped } = await composeEntry();
    expect(directories.slice(0, 2)).toEqual(['/docker', '/packages/cli/src/templates/pinned']);
    expect(grouped).toContain('versity/versitygw');
  });

  // The copy is held byte for byte (compose-test-stack-copy.test.ts): a pin moved without it is a
  // red pull request.
  test('the docs site’s copy is watched beside them, and a group holds each pinned image', async () => {
    const { directories, grouped } = await composeEntry();
    expect(directories.slice(2)).toEqual(['/dummy/docs-site/docker']);
    const pins = `${root}/packages/cli/src/templates/pinned/docker-compose.yml`;
    const { services } = Bun.YAML.parse(await Bun.file(pins).text()) as {
      readonly services: Readonly<Record<string, { readonly image: string }>>;
    };
    const pinned = Object.values(services).map(({ image }) => image.split(':')[0]);
    expect(pinned.sort()).toEqual(grouped.sort());
  });
});
