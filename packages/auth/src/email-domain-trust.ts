// Single responsibility: `emailDomains` — which addresses one identity provider may vouch for. A
// provider is one tenant's directory and its admin can assert ANY address, while a verified address
// is what links a sign-in to an existing account. So trust is per domain, exact, and one
// implementation for SAML (`samlIdentityProvider`) and OpenID Connect (`oidcLogin` and below it).

import { renderCauseValue } from '@ultimat3/core';
import { AuthError } from './errors';

/** A DNS name: labels of letters, digits and inner hyphens. No wildcard, no trailing dot. */
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

export interface EmailDomainsStatement {
  /** The call the app wrote, as the cause names it: `samlIdentityProvider`, `oidcLogin`. */
  readonly call: string;
  readonly provider: string;
  readonly domains: readonly string[];
  /** The call with the option filled in. */
  readonly fix: string;
}

/** The screened, lower-cased domain set. An empty list or a non-domain is `X_CONFIG_INVALID`. */
export function trustedEmailDomains(statement: EmailDomainsStatement): ReadonlySet<string> {
  const { call, provider } = statement;
  const domains = statement.domains.map((domain) => domain.trim().toLowerCase());
  const bad = domains.find((domain) => !DOMAIN.test(domain));
  if (domains.length === 0 || bad !== undefined) {
    throw new AuthError({
      code: 'X_CONFIG_INVALID',
      cause:
        bad === undefined
          ? `${call} ${renderCauseValue(provider)} trusts asserted addresses with no emailDomains, so its admin could assert any tenant's address`
          : `${call} ${renderCauseValue(provider)} lists ${renderCauseValue(bad)} in emailDomains, which is not a plain domain`,
      fix: statement.fix,
      meta: { provider },
    });
  }
  return new Set(domains);
}

/**
 * Whether `email`'s domain is one the provider owns. Only what follows the LAST `@` is a domain. An
 * address with a space around it is not the one without, which `normaliseEmail` would make of it.
 */
export function isTrustedAddress(email: string, domains: ReadonlySet<string>): boolean {
  const at = email.lastIndexOf('@');
  return at > 0 && email === email.trim() && domains.has(email.slice(at + 1).toLowerCase());
}
