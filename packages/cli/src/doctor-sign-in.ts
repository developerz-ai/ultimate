// `x doctor`'s sign-in check: an app with pages a visitor must sign in for, and no `auth.signInPath`.
// A browser that is refused one then gets a 401 page whose "Sign in" link is `/`, and the page it
// wanted is forgotten. A warning: such an app works, it only leaves its visitors at a wall. An app
// still signed in by `x new`'s development viewer, with no sign-in page, has none to name, and its
// boot says so.

// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { APP_CONFIG_FILE, errorDocsUrl, stripComments } from '@ultimat3/core';
import { describePages } from '@ultimat3/render';
import { loadSignInPath } from './app-auth';
import { loadApp } from './app-load';
import type { Finding } from './output';

export interface SignInFact {
  /** `auth.signInPath` as the boot reads it, or `null` when the app declares none. */
  readonly signInPath: string | null;
  /**
   * Pages behind a policy, or `undefined` where there is nothing to judge: the app did not load, or
   * its sign-in is still the development viewer and it has no page of its own.
   */
  readonly gated: readonly string[] | undefined;
}

/** The rule, pure. */
export function signInFindings(fact: SignInFact): readonly Finding[] {
  const [first, ...rest] = fact.gated ?? [];
  if (fact.signInPath !== null || first === undefined) return [];
  const wanted = rest.length === 0 ? `${first} needs` : `${first} and ${rest.length} more need`;
  return [
    {
      code: 'X_CONFIG_INVALID',
      cause: `${wanted} a signed-in visitor and no auth.signInPath is declared, so a browser that is refused one is shown a 401 whose "Sign in" link goes to /, and is never sent back to the page it wanted`,
      fix: `auth: { signInPath: '/sign-in' }   // in ${APP_CONFIG_FILE}, naming your sign-in page — or run x g sign-in --password, which writes the page and this line`,
      docs: errorDocsUrl('X_CONFIG_INVALID'),
      at: APP_CONFIG_FILE,
    },
  ];
}

/** The scaffold's authenticator, and the module it leans on until `x g sign-in` rewrites it. */
const AUTHENTICATOR = 'apps/web/app/auth/authenticator.ts';
const DEV_VIEWER = /\bfrom\s+['"]\.\/dev-actor['"]/;
/** `/sign-in`, `/login`, `/auth/signin`: a page an app with a door of its own calls it by. */
const SIGN_IN_PAGE = /\/(?:sign|log)-?in$/;

/** Whether an authenticator's source still leans on the development viewer. */
export const usesDevViewer = (source: string): boolean => DEV_VIEWER.test(stripComments(source));

async function onDevViewer(root: string): Promise<boolean> {
  const file = Bun.file(join(root, AUTHENTICATOR));
  return (await file.exists()) && usesDevViewer(await file.text());
}

/** Read off a real app root: the same config the boot reads, and the one route table. */
export async function signInProbe(root: string): Promise<SignInFact> {
  const signInPath = await loadSignInPath(root);
  const app = await loadApp(root);
  if (app.findings.length > 0) return { signInPath, gated: undefined };
  const pages = describePages();
  // The scaffold's authenticator reads real sessions too, so importing the viewer proves nothing
  // of an app that has a sign-in page.
  const door = pages.some((page) => SIGN_IN_PAGE.test(page.path));
  if (!door && (await onDevViewer(root))) return { signInPath, gated: undefined };
  return { signInPath, gated: pages.filter((page) => page.hasPolicy).map((page) => page.path) };
}
