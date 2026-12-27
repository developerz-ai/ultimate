// What `--shape offline` promises, read off its planned files: the default app whole, the post form
// written through realtime's outbox, a replay-safe `createPost`, both offline proofs as e2e suites,
// and the LAN recipe in its README.

import { describe, expect, test } from 'bun:test';
import { resetPageRealtime } from '@ultimat3/realtime';
import { mountIsland } from '@ultimat3/testing';
import { planNewApp } from '../../cmd-new';
import { buildIslands } from '../../island-bundle';
import { fixtureAppRoot, labelled } from '../island-fixture';
import type { GeneratedFile } from '../naming';
import { FALLBACK_E2E, WRITE_E2E } from './offline-e2e';

const files = planNewApp({ name: 'probe', example: true, shape: 'offline' });

const textAt = (path: string): string => {
  const file = files.find((candidate: GeneratedFile) => candidate.path === path);
  return file === undefined || typeof file.contents !== 'string' ? '' : file.contents;
};

describe('unit · x new --shape offline', () => {
  test('keeps every file of the default app: an offline app is the default, made durable', () => {
    const paths = files.map((file) => file.path);
    const base = planNewApp({ name: 'probe', example: true }).map((file) => file.path);
    expect(base.filter((path) => !paths.includes(path))).toEqual([]);
    expect(textAt('app.config.ts')).toContain("offline: { fallback: '/offline' }");
  });

  test('the form writes through useMutation and the outbox, never a bare transport call', () => {
    const island = textAt('apps/web/app/post/post-form.island.tsx');
    expect(island).toContain(
      "import { type MutatorLike, useMutation, useOutbox } from '@ultimat3/realtime';",
    );
    expect(island).toContain("name: 'createPost' satisfies keyof Api['actions']");
    expect(island).not.toContain('clientTransport');
    expect(island).not.toContain('endpoint');
    // The import resolves: an isolated install links only what the app declares.
    expect(textAt('package.json')).toMatch(/"@ultimat3\/realtime": "\d+\.\d+\.\d+"/);
  });

  test('after a save that failed the same text is sent again, and a double click is one write', async () => {
    const dir = 'apps/web/app/post';
    const file = `${dir}/post-form.island.tsx`;
    let refuse = true;
    let sent = 0;
    using root = await fixtureAppRoot('offline-form-retry', [
      { path: file, contents: textAt(file) },
      { path: `${dir}/ui.module.scss`, contents: '.item {\n  padding: 1rem;\n}\n' },
    ]);
    using mounted = await mountIsland({
      build: buildIslands,
      root: root.path,
      file,
      props: {
        locale: 'en',
        currency: 'USD',
        labels: { title: 'T', price: 'P', submit: 'S', saved: 'OK', queued: 'Q', retry: 'Again' },
      },
      globals: {
        performance: { now: () => 5_000 },
        fetch: (): Promise<Response> => {
          sent += 1;
          const denied = { code: 'X_FORBIDDEN', cause: 'denied', fix: 'x policy explain --json' };
          return Promise.resolve(
            Response.json(refuse ? denied : {}, { status: refuse ? 403 : 200 }),
          );
        },
      },
    });
    try {
      for (const [label, value] of Object.entries({ T: 'one', P: '1' })) {
        const field = labelled(mounted, label);
        if (field !== null) field.value = value;
        mounted.fire(field, 'input');
      }
      const save = async (): Promise<void> => {
        mounted.fire('form', 'submit', { preventDefault: () => {} });
        for (let turn = 0; turn < 40; turn += 1) await new Promise((next) => setTimeout(next, 0));
      };
      await save();
      expect(mounted.text('[data-role="status"]')).toBe('Again');
      refuse = false;
      await save();
      expect(mounted.text('[data-role="status"]')).toBe('OK');
      await save();
      expect(sent).toBe(2);
    } finally {
      resetPageRealtime();
    }
  }, 60_000);

  test('the page hands the form its queued label and no endpoint', () => {
    const page = textAt('apps/web/app/posts/page.tsx');
    expect(page).toContain("props: ['locale', 'currency', 'labels'],");
    expect(page).toContain("queued: t('app.post.queued'),");
    expect(page).not.toContain('derivePath');
    expect(textAt('packages/i18n/catalogs/en.json')).toContain('"queued": ');
  });

  test('the posts budget states the measured cost of offline replay', () => {
    const page = textAt('apps/web/app/posts/page.tsx');
    expect(page).toMatch(
      /  \/\/[^\n]*measured: 205,471 B[^\n]*\n(?:  \/\/[^\n]*\n)*?  \/\/[^\n]*why: the realtime boot[^\n]*\n(?:  \/\/[^\n]*\n)*  budget: \{ js: '203kb' \},/,
    );
  });

  test('createPost is idempotent, so a replayed write answers the first result', () => {
    expect(textAt('apps/web/app/post/actions/create-post.ts')).toContain('  idempotent: true,\n');
  });

  test('both offline proofs are e2e suites, cutting the network with the driver’s offline()', () => {
    for (const path of [FALLBACK_E2E, WRITE_E2E]) {
      expect(path).toMatch(/\.e2e\.test\.ts$/);
      expect(textAt(path)).toContain('await offline();');
      expect(textAt(path)).toContain('await page.waitForServiceWorker();');
    }
    expect(textAt(FALLBACK_E2E)).toContain("toContain(t('app.offline.title'))");
    expect(textAt(WRITE_E2E)).toContain('shown: 1 });');
  });

  test('README says how to open it from a phone: a LAN address, TLS, a trusted certificate', () => {
    const readme = textAt('README.md');
    expect(readme).toContain('bunx x dev --host "$LAN_IP" --tls');
    expect(readme).toContain('.x/tls/cert.pem');
    expect(readme).toContain('## 📶 Offline');
    expect(readme).toContain('## 🗺 Layout');
    expect(readme.indexOf('## 📶 Offline')).toBeLessThan(readme.indexOf('## 🗺 Layout'));
  });
});
