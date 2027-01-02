// Only a refusal observed at the read-only hook can qualify a keyed action for release.

import { ActionErrorsInvalidError, checkDeclaredErrors, isUltimateError } from '@ultimat3/core';
import { declaredStatusFor } from '@ultimat3/http';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import type { ActionRowArgs, AnyActionDef } from './action';
import { checkShownOutages, judgedHandler } from './declared-errors';

export interface IdempotencyRelease<TInput extends StandardSchemaV1> {
  readonly release: readonly string[];
  beforeEffects(args: ActionRowArgs<TInput>): void | Promise<void>;
}

export function normalizeActionRefusals<
  D extends Pick<AnyActionDef, 'errors' | 'idempotent' | 'idempotencyRelease' | 'native'>,
>(def: D): D {
  const errors = checkDeclaredErrors(def.errors, declaredStatusFor, 'this action');
  checkShownOutages(def.native?.shows);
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

// Private fields belong to the original receiver, not a descriptor-preserving clone.
function normalizedCopy<D extends object>(def: D, fields: object): D {
  const descriptors = Object.getOwnPropertyDescriptors(fields);
  for (
    let owner = def;
    owner !== null && owner !== Object.prototype;
    owner = Object.getPrototypeOf(owner)
  ) {
    for (const key of Reflect.ownKeys(owner)) {
      if (Object.hasOwn(descriptors, key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(owner, key);
      if (descriptor === undefined) continue;
      // Callable schemas are values: binding them would discard their Standard Schema metadata.
      if ((key === 'handle' || key === 'row') && typeof descriptor.value === 'function') {
        const method = descriptor.value;
        descriptor.value = method.bind(def);
        // The closed-errors contract scans declaration source, not the native bound wrapper.
        Object.defineProperty(descriptor.value, 'toString', {
          value: method.toString.bind(method),
        });
      }
      if (descriptor.get !== undefined) descriptor.get = descriptor.get.bind(def);
      if (descriptor.set !== undefined) descriptor.set = descriptor.set.bind(def);
      Object.defineProperty(descriptors, key, { value: descriptor, enumerable: true });
    }
  }
  return Object.create(Object.getPrototypeOf(def), descriptors);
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
