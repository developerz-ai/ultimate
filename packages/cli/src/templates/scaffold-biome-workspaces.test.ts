import { expect, test } from 'bun:test';

const readRootJson = (path: string): Promise<unknown> =>
  Bun.file(new URL(`../../../../${path}`, import.meta.url)).json();

test('each standalone reference app declares the framework Biome pin and its matching schema', async () => {
  const root = (await readRootJson('package.json')) as { devDependencies: Record<string, string> };
  const pin = root.devDependencies['@biomejs/biome'];
  expect(pin).toMatch(/^\d+\.\d+\.\d+$/);

  for (const app of ['dummy/docs-site', 'dummy/social-media-clone']) {
    const manifest = (await readRootJson(`${app}/package.json`)) as {
      devDependencies?: Record<string, string>;
    };
    const config = (await readRootJson(`${app}/biome.json`)) as { $schema?: string };
    expect({
      app,
      pin: manifest.devDependencies?.['@biomejs/biome'],
      schema: config.$schema,
    }).toEqual({
      app,
      pin,
      schema: `https://biomejs.dev/schemas/${pin}/schema.json`,
    });
  }
});
