// Only a refusal observed at the read-only hook can qualify a keyed action for release.

import { ActionErrorsInvalidError, checkDeclaredErrors, isUltimateError } from '@ultimat3/core';
import { declaredStatusFor } from '@ultimat3/http';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import type { ActionRowArgs, AnyActionDef } from './action';
import { judgedHandler } from './declared-errors';

export interface IdempotencyRelease<TInput extends StandardSchemaV1> {
  readonly release: readonly string[];
  beforeEffects(args: ActionRowArgs<TInput>): void | Promise<void>;
}

export function normalizeActionRefusals<
  D extends Pick<AnyActionDef, 'errors' | 'idempotent' | 'idempotencyRelease'>,
>(def: D): D {
  const errors = checkDeclaredErrors(def.errors, declaredStatusFor, 'this action');
  const preflight = def.idempotencyRelease;
  if (preflight === undefined) return errors === undefined ? def : normalizedCopy(def, { errors });

  const owner = 'this action (idempotencyRelease)';
  if (def.idempotent !== true || typeof preflight?.beforeEffects !== 'function') {
    throw new ActionErrorsInvalidError(
      owner,
      'idempotencyRelease',
      'requires idempotent: true and beforeEffects()',
    );
  }
  const release = checkDeclaredErrors(preflight.release, declaredStatusFor, owner);
  if (release === undefined || release.length === 0) {
    throw new ActionErrorsInvalidError(owner, 'release', 'must name at least one refusal code');
  }
  const declared = errors === undefined ? undefined : new Set(errors);
  for (const code of release) {
    if (declared !== undefined && !declared.has(code)) {
      throw new ActionErrorsInvalidError(owner, code, "is not in the action's closed errors: list");
    }
  }
  const idempotencyRelease = Object.freeze({
    release,
    beforeEffects: preflight.beforeEffects.bind(preflight),
  });
  return normalizedCopy(def, { ...(errors === undefined ? {} : { errors }), idempotencyRelease });
}

// Spreading a definition drops inherited methods and non-enumerable declaration fields.
function normalizedCopy<D extends object>(def: D, fields: object): D {
  return Object.create(Object.getPrototypeOf(def), {
    ...Object.getOwnPropertyDescriptors(def),
    ...Object.getOwnPropertyDescriptors(fields),
  });
}

export function actionPreflight(def: AnyActionDef, name: string) {
  const preflight = def.idempotencyRelease;
  if (preflight === undefined) return undefined;
  let refusal: unknown;
  return {
    async run(args: ActionRowArgs<StandardSchemaV1>): Promise<void> {
      try {
        await judgedHandler(def, name, () => preflight.beforeEffects(args));
      } catch (error) {
        if (isUltimateError(error) && preflight.release.includes(error.code)) refusal = error;
        throw error;
      }
    },
    refused: (error: unknown): boolean => refusal !== undefined && refusal === error,
  };
}
