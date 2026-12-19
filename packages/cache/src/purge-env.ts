// Single responsibility: environment → purge driver. The one place that decides which CDN a boot
// purges against, so `x dev`, a worker container and any custom host resolve it identically. Keyed
// on env, never an `app.config.ts` field the boot's one loader would read: the edge is a credential
// and a deployment's, and one image is purged against a different edge per environment.

import { ConfigInvalidError, logger, renderFixShellArg } from '@ultimat3/core';
import type { PurgeDriver } from './cdn';
import { noopPurgeDriver } from './cdn';
import { cloudflarePurgeDriver } from './purge-cloudflare';
import { fastlyPurgeDriver } from './purge-fastly';

/** The keys read here, and nothing else. Named once so docs and tests cannot drift from the code. */
export const CDN_PURGE_ENV_KEYS = [
  'FASTLY_API_TOKEN',
  'FASTLY_SERVICE_ID',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ZONE_ID',
] as const;

export type PurgeEnvironment = Readonly<Record<string, string | undefined>>;

export interface PurgeSelection {
  readonly driver: PurgeDriver;
  /**
   * Why this driver, in one line: the env key that selected it, or what to set to change it.
   * A boot prints it, so "does this replica purge anything" is never a guess. The key's name
   * only — `FASTLY_API_TOKEN` holds a credential, and this string reaches a log.
   */
  readonly detail: string;
}

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim().length === 0 ? undefined : value.trim();

/**
 * The keys this environment actually set, in declaration order. Read rather than assumed, because
 * the refusal below reaches a JSON diagnostic: a hardcoded token pair sends an operator who set
 * only `FASTLY_SERVICE_ID` and `CLOUDFLARE_ZONE_ID` to look at two variables they never set.
 * Names only — every one of these four keys may hold a credential.
 */
const configuredKeys = (env: PurgeEnvironment): readonly string[] =>
  CDN_PURGE_ENV_KEYS.filter((key) => nonEmpty(env[key]) !== undefined);

/** One CDN's keys: the id that claims it, and the token that authenticates the claim. */
interface CdnPair {
  readonly idKey: string;
  readonly tokenKey: string;
}

const FASTLY: CdnPair = { idKey: 'FASTLY_SERVICE_ID', tokenKey: 'FASTLY_API_TOKEN' };
const CLOUDFLARE: CdnPair = { idKey: 'CLOUDFLARE_ZONE_ID', tokenKey: 'CLOUDFLARE_API_TOKEN' };

/**
 * The id selects its provider, and the token is then required: a `FASTLY_SERVICE_ID` with no
 * token is a half-finished deploy, and treating it as "no CDN" is how an environment ships
 * believing it purges. The pair is named in the cause, so the missing half is the fix.
 */
function requireToken(env: PurgeEnvironment, pair: CdnPair): string {
  const value = nonEmpty(env[pair.tokenKey]);
  if (value === undefined) {
    throw new ConfigInvalidError({
      cause: `${pair.idKey} selects a CDN purge driver, but ${pair.tokenKey} is unset — the pair is incomplete`,
      fix: `printf '%s=%s\\n' ${renderFixShellArg(pair.tokenKey, '<the unset key>')} '<its value>' >> .env.production   # or unset ${pair.idKey} to purge nothing`,
      meta: { selectedBy: pair.idKey, missing: pair.tokenKey },
    });
  }
  return value;
}

/**
 * A token whose id is unset is not a claim: `CLOUDFLARE_API_TOKEN` is also wrangler's, terraform's
 * and every DNS script's, and refusing boot over it made an app rename a variable it never meant
 * for this module. It is still said once, because a deploy that meant to purge and forgot the id
 * would otherwise serve stale pages with no line anywhere explaining why. Key names only.
 */
function warnLoneToken(env: PurgeEnvironment, pair: CdnPair, other: CdnPair): void {
  if (nonEmpty(env[pair.tokenKey]) === undefined || nonEmpty(env[pair.idKey]) !== undefined) return;
  // Another edge already selected: setting this id too is the two-CDN refusal, never a fix.
  const otherSelected = nonEmpty(env[other.idKey]) !== undefined;
  logger.warn('X_CACHE_PURGE_PARTIAL', {
    code: 'X_CACHE_PURGE_PARTIAL',
    cause: `${pair.tokenKey} is set but ${pair.idKey} is not, so no CDN is purged through it — only the id selects a purge driver, and a token alone may belong to another tool`,
    fix: otherSelected
      ? `grep -c '^${other.idKey}=' .env.production   # ${other.idKey} already selects the purge: nothing to do; to switch edges, delete that pair before setting ${pair.idKey}`
      : `printf '%s=%s\\n' ${renderFixShellArg(pair.idKey, '<the id key>')} '<its value>' >> .env.production   # to purge through it; if the token is another tool's, nothing to do`,
    meta: {
      set: pair.tokenKey,
      missing: pair.idKey,
      ...(otherSelected ? { selectedBy: other.idKey } : {}),
    },
  });
}

/**
 * An id selects its CDN; no id purges nothing, which is the honest default for a process with no
 * edge in front of it. Two ids at once is refused rather than resolved: whichever this picked
 * would be the one an operator did not mean half the time, and the other edge would serve a stale
 * page nobody can explain.
 */
export function selectPurgeDriver(env: PurgeEnvironment): PurgeSelection {
  const fastlyId = nonEmpty(env[FASTLY.idKey]);
  const cloudflareId = nonEmpty(env[CLOUDFLARE.idKey]);

  if (fastlyId !== undefined && cloudflareId !== undefined) {
    const configured = configuredKeys(env);
    throw new ConfigInvalidError({
      cause: `two CDNs claim the same purge: ${configured.join(', ')} are set`,
      fix: "sed -i.bak -E '/^CLOUDFLARE_(API_TOKEN|ZONE_ID)=/d' .env.production   # or '/^FASTLY_(API_TOKEN|SERVICE_ID)=/d' — keep one pair: a process purges exactly one edge",
      meta: { configured },
    });
  }

  warnLoneToken(env, FASTLY, CLOUDFLARE);
  warnLoneToken(env, CLOUDFLARE, FASTLY);

  // `detail` names the pair by its token key, as it did when the token selected: the boot line
  // (`cdn=external(fastly via FASTLY_API_TOKEN)`) is read by operators and tests alike.
  if (fastlyId !== undefined) {
    return {
      driver: fastlyPurgeDriver({ apiToken: requireToken(env, FASTLY), serviceId: fastlyId }),
      detail: FASTLY.tokenKey,
    };
  }

  if (cloudflareId !== undefined) {
    return {
      driver: cloudflarePurgeDriver({
        apiToken: requireToken(env, CLOUDFLARE),
        zoneId: cloudflareId,
      }),
      detail: CLOUDFLARE.tokenKey,
    };
  }

  return {
    driver: noopPurgeDriver(),
    detail:
      'no edge in front of this process — set FASTLY_SERVICE_ID + FASTLY_API_TOKEN, or CLOUDFLARE_ZONE_ID + CLOUDFLARE_API_TOKEN',
  };
}
