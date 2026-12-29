import { expect, test } from 'bun:test';

const readRootJson = (path: string): Promise<unknown> =>
  Bun.file(new URL(`../../../../${path}`, import.meta.url)).json();

test('the root and standalone reference apps use schemas matching the framework Biome pin', async () => {
  const root = (await readRootJson('package.json')) as { devDependencies: Record<string, string> };
  const pin = root.devDependencies['@biomejs/biome'];
  expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
  const schema = `https://biomejs.dev/schemas/${pin}/schema.json`;
  const config = (await readRootJson('biome.json')) as { $schema?: string };
  expect(config.$schema).toBe(schema);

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
      schema,
    });
  }
});
