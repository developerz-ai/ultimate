// Single responsibility: one person out of the org they were in, by whichever door: a member removed, a
// sign-in that answers no org. What was held there goes with the membership, api keys included.

import type { AuthAdapter } from './adapter';
import type { Auth } from './auth';
import { authWriteFailed } from './errors';

/**
 * `AuthAdapter.removeFromOrg`, or its writes one after another on an adapter written before it. Answers
 * whether they were a member: whoever is in another org by now keeps what they have there.
 */
export async function removeFromOrg(auth: Auth, userId: string, orgId: string): Promise<boolean> {
  const { adapter } = auth;
  const at = auth.clock.now();
  if (adapter.removeFromOrg !== undefined) return await adapter.removeFromOrg(userId, orgId, at);
  const member = await leave(adapter, userId, orgId);
  for (const key of await adapter.listApiKeys(userId)) {
    const ends = key.orgId === orgId || (member && key.orgId !== null);
    if (ends && key.userId === userId && key.revokedAt === null) {
      await adapter.revokeApiKey(key.id, at);
    }
  }
  return member;
}

async function leave(adapter: AuthAdapter, userId: string, orgId: string): Promise<boolean> {
  const isMember = async () => (await adapter.findUserById(userId))?.orgId === orgId;
  if (!(await isMember())) return false;
  const out = { orgId: null, roles: [], permissions: [], scopes: [] };
  if ((await adapter.updateUser(userId, out, { orgId })) !== null) return true;
  // Nothing written: they moved since the read, or the write was lost.
  if (await isMember()) throw authWriteFailed('updateUser', 'x_users');
  return false;
}
