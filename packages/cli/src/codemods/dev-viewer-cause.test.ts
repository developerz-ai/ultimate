// The dev-viewer-cause codemod: the scaffold's old warning becomes today's, byte for byte, so
// `x g sign-in --oidc` still knows the file as `x new`'s; an app's own words are left alone.

import { describe, expect, test } from 'bun:test';
import { names } from '../templates/naming';
import { authFiles } from '../templates/scaffold-auth';
import { memoryCodemodApp } from './codemod';
import { codemod, VIEWER_CAUSE } from './dev-viewer-cause';

const PATH = 'apps/web/app/auth/authenticator.ts';
const today = String(authFiles(names('shop')).find((file) => file.path === PATH)?.contents);

describe('unit · codemod dev-viewer-cause', () => {
  test('the file x new wrote before becomes the one it writes today, once', async () => {
    const app = memoryCodemodApp({ [PATH]: today.replace(VIEWER_CAUSE.to, VIEWER_CAUSE.from) });
    expect(app.files[PATH]).toContain('no sign-in page yet');
    expect(await codemod.run(app)).toEqual({ changed: [PATH], skipped: [] });
    expect(app.files[PATH]).toBe(today);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a reworded warning, and an app with no such file, are left alone and not listed', async () => {
    const own = today.replace(VIEWER_CAUSE.to, 'answers as a viewer while you develop');
    const app = memoryCodemodApp({ [PATH]: own });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files[PATH]).toBe(own);
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });
});
