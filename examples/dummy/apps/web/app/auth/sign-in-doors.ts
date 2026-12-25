/** The ways in this deploy has, for a page that offers them: a link per leg `./sign-in-routes.ts` mounts. */

import { isLocal } from '@ultimat3/core';
import { DEV_OIDC_PROVIDER } from './dev-sign-in';
import { SSO_PROVIDER } from './sign-in-paths';
import { ssoConfigFrom } from './sso';

export type SignInDoor = 'github' | 'corp' | 'dev';

export const signInDoors = (
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): readonly SignInDoor[] => [
  ...((env['GITHUB_CLIENT_ID'] ?? '') === '' ? [] : (['github'] as const)),
  ...(ssoConfigFrom(env) === null ? [] : ([SSO_PROVIDER] as const)),
  ...(isLocal({ env, fallback: 'production' }) ? ([DEV_OIDC_PROVIDER] as const) : []),
];

export const signInPath = (door: SignInDoor): string => `/auth/sso/${door}`;
