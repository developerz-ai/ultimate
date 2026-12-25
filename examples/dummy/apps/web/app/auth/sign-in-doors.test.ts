// The ways in a page may offer are the ones this deploy has: a link per provider that is set up,
// and the development issuer on this machine alone.
import { expect, unitTest } from '@ultimat3/testing';
import { signInDoors, signInPath } from './sign-in-doors';

unitTest('a deploy offers what it configured, and development its own issuer', () => {
  const production = { ULTIMATE_ENV: 'production' };
  expect(signInDoors(production)).toEqual([]);
  expect(signInDoors({ ...production, GITHUB_CLIENT_ID: 'id' })).toEqual(['github']);
  expect(
    signInDoors({
      ...production,
      POSTLY_SSO_IDP_METADATA: '<xml/>',
      POSTLY_SSO_EMAIL_DOMAINS: 'acme.example',
    }),
  ).toEqual(['corp']);
  expect(signInDoors({ ULTIMATE_ENV: 'development' })).toEqual(['dev']);
  // A process that names no environment is production.
  expect(signInDoors({})).toEqual([]);
  expect(signInPath('corp')).toBe('/auth/sso/corp');
});
