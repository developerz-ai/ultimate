// The helm-liveness-grace codemod: a chart `x new` wrote before 33.6.0 ends a stuck worker as today's
// does, and one that says its own grace, or asks another probe, is left alone.

import { describe, expect, test } from 'bun:test';
import { names } from '../templates/naming';
import { helmFiles } from '../templates/scaffold-helm';
import { memoryCodemodApp } from './codemod';
import { codemod } from './helm-liveness-grace';

const PATH = 'docker/helm/templates/_helpers.tpl';
const TODAY = String(helmFiles(names('shop')).find((file) => file.path === PATH)?.contents);
const LINE = /^ {4}terminationGracePeriodSeconds: .*\n/m;
const OLDER = TODAY.replace(LINE, '');

describe('unit · codemod helm-liveness-grace', () => {
  test('an older chart gets the line x new writes today, in the same place, once', async () => {
    expect(OLDER).not.toBe(TODAY);
    const app = memoryCodemodApp({ [PATH]: OLDER });
    expect(await codemod.run(app)).toEqual({ changed: [PATH], skipped: [] });
    expect(app.files[PATH]).toBe(TODAY);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a grace of the app\u2019s own stays', async () => {
    const own = OLDER.replace(
      /( {4}httpGet: \{ path: \/healthz, port: metrics \}\n {4}periodSeconds: 15\n)/,
      '$1    terminationGracePeriodSeconds: 90\n',
    );
    expect(own).not.toBe(OLDER);
    const app = memoryCodemodApp({ [PATH]: own });
    expect((await codemod.run(app)).changed).toEqual([]);
    expect(app.files[PATH]).toBe(own);
  });

  test('an app with no chart has nothing to change', async () => {
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });
});
