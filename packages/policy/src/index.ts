// The public surface of @ultimat3/policy. Explicit, never `export *`.
// The `policy.decision` payload is core's (the bus is tier 0); re-exported, never a second shape.
export type { PolicyDecisionEvent } from '@ultimat3/core';
export type { InputPolicyArgs, InputPredicate } from './can-input';
export { canInput } from './can-input';
export type { DefinePolicyInput } from './define';
export { definePolicy } from './define';
export { denialCode, denialReason } from './denial-parts';
export type { PolicyErrorCode } from './errors';
export {
  denialError,
  POLICY_BORROWED_ERROR_CODES,
  PolicyDenialError,
  PolicyError,
  permissionUnknown,
  policyForbidden,
  policyMissing,
} from './errors';
export type {
  EvaluateArgs,
  EvaluateEachArgs,
  EvaluateOptions,
  PolicyEvaluation,
} from './evaluate';
export { codeOf, evaluate, evaluateEach, explain, reasonOf } from './evaluate';
export { actorHas, actorPermissions } from './grant-index';
export type {
  ActorStageSubject,
  GuardedPrimitive,
  GuardSubject,
  InputStageSubject,
  PrimitiveDenial,
  PrimitiveSurface,
  PrimitiveSurfaces,
} from './guard-primitive';
export { guardPrimitive, PRIMITIVE_POLICY_SURFACES } from './guard-primitive';
export type { KnownPermission, Permission, PermissionRegistry, PermissionSet } from './permissions';
export {
  assertPermission,
  clearPermissions,
  definePermissions,
  isKnownPermission,
  knownPermissions,
  permissionDeclarationSites,
  resourceOf,
  restorePermissions,
} from './permissions';
export type {
  ActorPolicyArgs,
  ActorPredicate,
  Policy,
  PolicyArgs,
  PolicyDecision,
  PolicyKind,
  PolicyPredicate,
  Recorder,
  TraceEntry,
} from './policy';
export {
  ALLOWED,
  allow,
  and,
  can,
  canActor,
  denied,
  deny,
  not,
  or,
  policyCapability,
  policyPermissions,
} from './policy';
export { admitsAnonymous } from './policy-anonymous';
export type { PreInputArgs } from './pre-input';
export { decideBeforeInput, enforceBeforeInput } from './pre-input';
export type { Actor, RoleDef, RoleMap } from './roles';
export {
  clearRoles,
  defineRoles,
  expandRoles,
  grantMatches,
  restoreRoles,
  roleDeclarationSites,
  roleDefinitions,
  rolesGranting,
} from './roles';
export { isAboutRow } from './row-error';
export type {
  PolicyScope,
  ScopeAnd,
  ScopeColumn,
  ScopeCondition,
  ScopeNode,
  ScopeOperator,
  ScopeOr,
  ScopeVia,
} from './scope';
export { policyScope, scoped } from './scope';
export { decidesWithoutRow, scopedFix } from './scope-fix';
export { signedIn } from './signed-in';
export type {
  DenialStatus,
  HttpDenial,
  JobDenial,
  LiveDenial,
  McpDenial,
  Surface,
  SurfaceDenial,
} from './surfaces';
export { assertAllowed, enforce, enforceHttp } from './surfaces';
export type { MatrixArgs, MatrixRow, NamedActor, PolicyMatrix } from './test-kit';
export { policyMatrix, testActor } from './test-kit';
