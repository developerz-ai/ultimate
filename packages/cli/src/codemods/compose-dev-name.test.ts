// The compose-dev-name codemod: a dev compose file as 32.0.0 wrote it comes back as x new writes it
// today, named `<app>-dev`; a named file stays, and one it cannot read is reported, never guessed.

import { describe, expect, test } from 'bun:test';
import { names } from '../templates/naming';
import { devProjectBlock, docsFiles } from '../templates/scaffold-docs';
import { memoryCodemodApp } from './codemod';
import { codemod, DEV_COMPOSE_PATH } from './compose-dev-name';

const app = names('shop');
const today = String(docsFiles(app).find((file) => file.path === DEV_COMPOSE_PATH)?.contents);
const older = today.replace(devProjectBlock(app), '');

describe('unit · codemod compose-dev-name', () => {
  test('a dev compose file as 32.0.0 wrote it comes back as x new writes it today, and stays', async () => {
    expect(older).not.toBe(today);
    expect(older).not.toMatch(/^name:/m);
    const files = memoryCodemodApp({ [DEV_COMPOSE_PATH]: older });
    expect(await codemod.run(files)).toEqual({ changed: [DEV_COMPOSE_PATH], skipped: [] });
    expect(files.files[DEV_COMPOSE_PATH]).toBe(today);
    expect(today).toMatch(/^name: shop-dev$/m);
    expect(await codemod.run(files)).toEqual({ changed: [], skipped: [] });
  });

  test('a file that names its own project is left alone', async () => {
    const own = older.replace('services:', 'name: mine\nservices:');
    const files = memoryCodemodApp({ [DEV_COMPOSE_PATH]: own });
    expect(await codemod.run(files)).toEqual({ changed: [], skipped: [] });
    expect(files.files[DEV_COMPOSE_PATH]).toBe(own);
  });

  test('no dev compose file, no change', async () => {
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });

  test('a file with no db database to name the project from is reported, and left alone', async () => {
    const own = 'services:\n  postgres:\n    image: postgres:18-alpine\n';
    const files = memoryCodemodApp({ [DEV_COMPOSE_PATH]: own });
    const result = await codemod.run(files);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((one) => one.path)).toEqual([DEV_COMPOSE_PATH]);
    expect(files.files[DEV_COMPOSE_PATH]).toBe(own);
  });
});
