// Single responsibility: how `samlIdentityProvider` states which asserted addresses its IdP may
// vouch for. SAML carries no `email_verified`, so the statement is required, and `true` names its
// domains. What a domain is, and which address is in one, is `email-domain-trust.ts`'s — shared
// with OpenID Connect.

import { trustedEmailDomains } from './email-domain-trust';

/** The trust half of `SamlIdentityProviderConfig`: `true` cannot be written without its domains. */
export type SamlEmailTrust =
  | {
      /** The IdP's addresses are never treated as verified: they cannot link or create accounts. */
      readonly trustEmail: false;
      readonly emailDomains?: undefined;
    }
  | {
      /** Addresses in `emailDomains` are verified; any other is not, and cannot link. */
      readonly trustEmail: true;
      /** The domains this IdP owns, exactly — a subdomain is listed on its own. Never empty. */
      readonly emailDomains: readonly string[];
    };

/** The screened, lower-cased domain set; refuses at construction, never at the first login. */
export function samlTrustedDomains(provider: string, trust: SamlEmailTrust): ReadonlySet<string> {
  if (!trust.trustEmail) return new Set();
  return trustedEmailDomains({
    call: 'samlIdentityProvider',
    provider,
    domains: trust.emailDomains ?? [],
    fix: "samlIdentityProvider({ trustEmail: true, emailDomains: ['corp.example'] })  // the exact domains this IdP owns, or trustEmail: false",
  });
}
