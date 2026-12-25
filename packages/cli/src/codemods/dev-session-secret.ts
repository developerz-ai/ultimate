// 33.2.0: the development SESSION_SECRET is as long as the framework asks. `x new` wrote 26
// characters under a floor of 32: the first page of `x dev` logged `auth.client_scope.process_key`,
// and an OAuth sign-in there threw. Only that placeholder moves; it was never a secret. A short
// value of the developer's own is listed, never printed.

import type { Codemod } from './codemod';

const ENV = '.env.development';
const PLACEHOLDER = /^SESSION_SECRET=dev-only-not-a-real-secret(?=[ \t]*$)/m;

export const DEV_SESSION_SECRET = 'SESSION_SECRET=dev-only-not-a-real-secret-never-deploy-it';

/** What `handshakeSecret` (`@ultimat3/auth`) asks for; its test holds the two together. */
const MIN_LENGTH = 32;
const OWN = /^(?:export[ \t]+)?SESSION_SECRET[ \t]*=[ \t]*(.*)$/m;

/** The value as the shell reads it: its quotes off, a comment after an unquoted one gone. */
const secretIn = (text: string): string | undefined => {
  const raw = OWN.exec(text)?.[1]?.trim();
  if (raw === undefined) return undefined;
  const quoted = /^(['"])(.*?)\1/.exec(raw);
  return quoted === null ? raw.replace(/[ \t]+#.*$/, '') : (quoted[2] ?? '');
};

export const codemod: Codemod = {
  id: 'dev-session-secret',
  // Repaired since 33.2.0, which said nothing of what it left: an app on it runs this again.
  since: '33.3.0',
  summary: `${ENV}: the placeholder SESSION_SECRET is 32 characters or more, so x dev can sign an OAuth handshake`,
  async run(app) {
    const text = await app.read(ENV);
    const next = text?.replace(PLACEHOLDER, DEV_SESSION_SECRET);
    if (text === undefined || next === undefined) return { changed: [], skipped: [] };
    if (next === text) {
      const own = secretIn(text);
      if (own === undefined || own.length >= MIN_LENGTH) return { changed: [], skipped: [] };
      const reason = `its SESSION_SECRET is your own and shorter than ${String(MIN_LENGTH)} characters, so it was kept: x dev signs with a key of its own process, and an OAuth sign-in there throws, until it is ${String(MIN_LENGTH)} characters or more`;
      return { changed: [], skipped: [{ path: ENV, reason }] };
    }
    await app.write(ENV, next);
    return { changed: [ENV], skipped: [] };
  },
};
