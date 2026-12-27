// The permission and role registries are the process's: a file that declares its own finds what other
// files declared and leaves that behind it, with where each was declared.

import { afterAll, beforeEach } from 'bun:test';
import {
  clearPermissions,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
} from './permissions';
import { clearRoles, restoreRoles, roleDeclarationSites, roleDefinitions } from './roles';

/** Called once, at the top of a test file: both are empty as each test begins, and as found after. */
export function isolateRegistries(): void {
  const permissions = knownPermissions();
  const permissionSites = permissionDeclarationSites();
  const roles = roleDefinitions();
  const roleSites = roleDeclarationSites();
  beforeEach(() => {
    clearPermissions();
    clearRoles();
  });
  afterAll(() => {
    restorePermissions(permissions, permissionSites);
    restoreRoles(roles, roleSites);
  });
}
