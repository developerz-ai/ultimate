// The dev-session-secret codemod: the placeholder an older `x new` wrote becomes today's, which the
// handshake accepts; any other value is the developer's.

import { describe, expect, test } from 'bun:test';
import { handshakeSecret } from '@ultimat3/auth';
import { names } from '../templates/naming';
import { repoFiles } from '../templates/scaffold-repo';
import { memoryCodemodApp } from './codemod';
import { codemod, DEV_SESSION_SECRET } from './dev-session-secret';

const ENV = '.env.development';
const today = String(
  repoFiles(names('shop'), '33.2.0', true).find((file) => file.path === ENV)?.contents,
);
const OLD = 'SESSION_SECRET=dev-only-not-a-real-secret';

describe('unit · codemod dev-session-secret', () => {
  test('the placeholder becomes the one x new writes today, once', async () => {
    const app = memoryCodemodApp({ [ENV]: today.replace(DEV_SESSION_SECRET, OLD) });
    expect(app.files[ENV]).not.toBe(today);
    expect(await codemod.run(app)).toEqual({ changed: [ENV], skipped: [] });
    expect(app.files[ENV]).toBe(today);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('the old value is refused by the handshake, the new one accepted', () => {
    const asEnv = (line: string) => ({ SESSION_SECRET: line.slice(line.indexOf('=') + 1) });
    expect(() => handshakeSecret(asEnv(OLD))).toThrow();
    const { SESSION_SECRET } = asEnv(DEV_SESSION_SECRET);
    expect(handshakeSecret({ SESSION_SECRET })).toBe(SESSION_SECRET);
  });

  test("a short value of the developer's own is kept and listed, and never printed", async () => {
    const short = 'correct-horse-battery-staple-ok';
    expect(short).toHaveLength(31);
    expect(() => handshakeSecret({ SESSION_SECRET: short })).toThrow();
    for (const line of [short, `"${short}"   # mine`, `${short} # mine`, '']) {
      const app = memoryCodemodApp({ [ENV]: `SESSION_SECRET=${line}\n` });
      const { changed, skipped } = await codemod.run(app);
      expect([changed, app.files[ENV]]).toEqual([[], `SESSION_SECRET=${line}\n`]);
      expect(skipped.map((one) => one.path)).toEqual([ENV]);
      expect(skipped[0]?.reason).toContain('32 characters');
      // Nor a part of it: four characters are enough to know it by.
      for (let at = 0; at + 4 <= short.length; at += 1) {
        expect(skipped[0]?.reason).not.toContain(short.slice(at, at + 4));
      }
    }
    // One longer is what the handshake accepts, and nothing is said of it.
    const held = `${short}k`;
    expect(handshakeSecret({ SESSION_SECRET: held })).toBe(held);
    const app = memoryCodemodApp({ [ENV]: `SESSION_SECRET=${held}\n` });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test("any other value, and a file without one, is the developer's", async () => {
    for (const text of [`${OLD}-of-mine\n`, `# ${OLD}\n`, 'PORT=3000\n']) {
      const app = memoryCodemodApp({ [ENV]: text });
      expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
      expect(app.files[ENV]).toBe(text);
    }
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });
});
