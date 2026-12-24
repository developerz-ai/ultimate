// 33.2.0: the development SESSION_SECRET is as long as the framework asks. `x new` wrote 26
// characters under a floor of 32: the first page of `x dev` logged `auth.client_scope.process_key`,
// and an OAuth sign-in there threw. Only that placeholder moves; it was never a secret.

import type { Codemod } from './codemod';

const ENV = '.env.development';
const PLACEHOLDER = /^SESSION_SECRET=dev-only-not-a-real-secret(?=[ \t]*$)/m;

export const DEV_SESSION_SECRET = 'SESSION_SECRET=dev-only-not-a-real-secret-never-deploy-it';

export const codemod: Codemod = {
  id: 'dev-session-secret',
  since: '33.2.0',
  summary: `${ENV}: the placeholder SESSION_SECRET is 32 characters or more, so x dev can sign an OAuth handshake`,
  async run(app) {
    const text = await app.read(ENV);
    const next = text?.replace(PLACEHOLDER, DEV_SESSION_SECRET);
    if (next === undefined || next === text) return { changed: [], skipped: [] };
    await app.write(ENV, next);
    return { changed: [ENV], skipped: [] };
  },
};
