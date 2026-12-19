// Single responsibility: an agent's declared `models` — the set every run's model must come from.
// Screened at declaration (`screenModels`), then held per run after the model is resolved
// (`assertDeclaredModel`), so a stored per-run override can narrow the model, never widen it.

import type { StandardSchemaV1 } from '@ultimat3/schema';
import type { AgentDef } from './agent-def';
import { AiRequestInvalidError } from './errors';
import type { ModelId } from './models';
import type { PromptVars } from './prompt';

/** Each id as a single-quoted TS literal, so an id holding a quote still pastes as valid code. */
const quoted = (id: string): string =>
  `'${id.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\n', '\\n')}'`;
const listed = (models: readonly ModelId[]): string => models.map(quoted).join(', ');

/** The first slot that is no model id — a hole included — read by index, never copied. */
function invalidSlot(models: readonly unknown[]): boolean {
  for (let index = 0; index < models.length; index += 1) {
    if (!Object.hasOwn(models, index)) return true;
    const id = models[index];
    if (typeof id !== 'string' || id === '') return true;
  }
  return false;
}

/**
 * The set, screened where it is written: `agent()` runs at module scope, so an empty set (no run
 * could ever start), a fixed `model` or a `fallbackModels` id outside its own set fails the boot,
 * not the first run. The REGISTRY is not asked here — a row is registered at boot, after this
 * module loads; the run's own `modelSpec` refuses an unregistered id (`X_AI_MODEL_UNKNOWN`).
 */
export function screenModels<
  TInput extends StandardSchemaV1,
  TOutput extends StandardSchemaV1,
  V extends PromptVars,
>(def: AgentDef<TInput, TOutput, V>): void {
  const models: unknown = def.models;
  if (models === undefined) return;
  const name = def.prompt.ref;
  if (!Array.isArray(models) || models.length === 0 || invalidSlot(models)) {
    throw new AiRequestInvalidError({
      detail: `agent "${name}" models is not a non-empty list of model ids`,
      fix: "models: ['house-small', 'house-large'] // on the agent — ids your app registerModel-ed, at least one",
    });
  }
  if (typeof def.model === 'string' && !models.includes(def.model)) {
    throw new AiRequestInvalidError({
      detail: `agent "${name}" declares model "${def.model}", which its own models list leaves out`,
      fix: `models: [${listed([...(models as ModelId[]), def.model])}] // on the agent — or set model to one it lists`,
    });
  }
  // A failover answers the run too: an id outside the set is a model the run may end up on.
  const outside = (def.fallbackModels ?? []).filter((id) => !models.includes(id));
  if (outside.length > 0) {
    throw new AiRequestInvalidError({
      detail: `agent "${name}" falls back to ${listed(outside)}, which its own models list leaves out`,
      fix: `models: [${listed([...(models as ModelId[]), ...outside])}] // on the agent — or drop ${listed(outside)} from fallbackModels`,
    });
  }
}

/**
 * The run's resolved model — its `model()` pick, or the prompt's or the gateway's it fell through
 * to — against the declared set. Refused, never swapped for a listed one: a stored override that
 * names a model the agent was not declared for is a wrong row, and running on another model
 * silently would hide that until its answers were compared.
 */
export function assertDeclaredModel(
  agent: string,
  models: readonly ModelId[] | undefined,
  model: ModelId,
): void {
  if (models === undefined || models.includes(model)) return;
  throw new AiRequestInvalidError({
    detail: `agent "${agent}" run resolved model "${model}", outside its declared models [${listed(models)}] — a run may only pick a declared model`,
    fix: `model: ({ input, ctx }) => ${quoted(models[0] ?? '')} // one of ${listed(models)} — or add "${model}" to models on the agent declaration`,
  });
}
