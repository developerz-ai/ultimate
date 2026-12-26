// What a scorer is, and the built-in ones.
//
// A scorer returns 0..1 for one answer. Deterministic scorers are preferred and cheap; a judge
// is a model call, which means it is itself a measuring instrument that can drift — so its
// prompt is a versioned artifact and its hash is part of the scorer's name.

import { assert, finiteCount, finiteOption } from '@ultimat3/core';
import type { AgentRunUsage } from './agent-usage';
import type { Gateway } from './gateway';
import type { Prompt } from './prompt';
import { type GenerateResult, isTruncated } from './provider';

/** One tool call an agent eval's run made, answered by the eval's double. */
export interface EvalToolCall {
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
}

/** What an agent eval's run did beside answering — handed to every scorer of the agent arm. */
export interface EvalRun {
  readonly turns: number;
  /** In the order the model asked for them. */
  readonly toolCalls: readonly EvalToolCall[];
  readonly usage: AgentRunUsage;
}

/** What a scorer reads. `run` is present on the agent arm (`defineEval({ agent })`) only. */
export interface ScorerInput {
  /** The answer: the model's text, or on the agent arm the validated output as JSON. */
  readonly output: string;
  readonly expected?: string;
  readonly run?: EvalRun;
}

/** A scorer returns 0..1. Deterministic scorers are preferred; judges are a last resort. */
export interface Scorer {
  readonly name: string;
  score(input: ScorerInput): Promise<number> | number;
}

/**
 * Scores outside 0..1 are a scorer bug; clamping keeps one from skewing a whole run's mean.
 *
 * `NaN` is the case a pair of comparisons cannot express, and it is the dangerous one: both
 * `n < 0` and `n > 1` are false for it, so it propagated through `mean()` into `EvalResult.score`,
 * and `regressionsAgainst`'s `now < was - tolerance` is false for `NaN` too — the run reported a
 * pass over a number that measured nothing. The trigger is ordinary arithmetic in an app's own
 * scorer: `output.length / expected.length` on a case that declares no `expected`.
 *
 * Zero rather than a throw, and rather than a new code: zero is a REGRESSION against any recorded
 * baseline, so the scorer bug surfaces through `X_EVAL_THRESHOLD`, which already names the case
 * that produced it. It also makes recording and gating agree — `ULTIMATE_EVAL_RECORD=1` wrote
 * `"score": null` for a `NaN`, which `parseBaseline` then refuses as `X_EVAL_BASELINE_INVALID`.
 */
export const clampScore = (n: number): number =>
  Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : n > 0 ? 1 : 0;

/** Exact match after trimming. The strictest and cheapest scorer; prefer it when it fits. */
export const exact: Scorer = {
  name: 'exact',
  score: ({ output, expected }) => (output.trim() === (expected ?? '').trim() ? 1 : 0),
};

/** Case-insensitive substring. For "did it mention X" without pinning the phrasing. */
export const contains: Scorer = {
  name: 'contains',
  score: ({ output, expected }) =>
    expected !== undefined && output.toLowerCase().includes(expected.toLowerCase()) ? 1 : 0,
};

/**
 * 1 when the agent's run called `tool` at least once, else 0 — and 0 on the prompt arm, which has
 * no run. Named per tool, so two of them on one eval are two columns rather than one overwritten.
 */
export function calledTool(tool: string): Scorer {
  return {
    name: `called-tool:${tool}`,
    score: ({ run }) => (run?.toolCalls.some((call) => call.name === tool) === true ? 1 : 0),
  };
}

/** Output parses as JSON. Pairs with a prompt that declares an `output` schema. */
export const jsonValid: Scorer = {
  name: 'json-valid',
  score: ({ output }) => {
    try {
      JSON.parse(output);
      return 1;
    } catch {
      return 0;
    }
  },
};

/** Output parses AND satisfies the required keys of `schema`. */
export function jsonSchemaValid(required: readonly string[]): Scorer {
  return {
    name: 'json-schema-valid',
    score: ({ output }) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(output);
      } catch {
        return 0;
      }
      if (typeof parsed !== 'object' || parsed === null) return 0;
      const record = parsed as Record<string, unknown>;
      // `Object.hasOwn`, never `record[key] !== undefined`: the keys are the CALLER's and the
      // object is a `JSON.parse` result carrying `Object.prototype`, so the index read answered
      // "present" for `constructor`, `toString`, `valueOf` and `hasOwnProperty` — a full 1 out of
      // the scorer whose job is saying the answer holds none of them. It also read a declared
      // `null` as absent, which is the same mistake pointing the other way.
      const present = required.filter((key) => Object.hasOwn(record, key)).length;
      return required.length === 0 ? 1 : present / required.length;
    },
  };
}

/**
 * Graded numeric closeness — 1 at exact, 0 at or beyond `tolerance`. `tolerance: 0` is exact match.
 * Screened at declaration: a `NaN` scored every answer `NaN`, a negative one every answer 0.
 */
export function numericTolerance(tolerance: number): Scorer {
  finiteOption('numericTolerance', 'tolerance', tolerance);
  assert(
    tolerance >= 0,
    `numericTolerance tolerance is ${String(tolerance)}: a distance cannot be negative, so every answer would score 0`,
    'numericTolerance(0)   # 0 is exact match; a positive tolerance grades closeness',
  );
  return {
    name: 'numeric-tolerance',
    score: ({ output, expected }) => {
      const got = Number.parseFloat(output.trim());
      const want = Number.parseFloat((expected ?? '').trim());
      if (Number.isNaN(got) || Number.isNaN(want)) return 0;
      const delta = Math.abs(got - want);
      // Exact first: at `tolerance: 0`, `0 >= 0` read an exact match as out of range.
      if (delta === 0) return 1;
      return delta >= tolerance ? 0 : 1 - delta / tolerance;
    },
  };
}

/**
 * A decimal from 0 to 1, told by its digits: as a number, `1.00000000000000001` is 1.
 */
const ZERO_TO_ONE = /^\+?(?:0+|0*\.\d+|0*1(?:\.0+)?)$/;

/**
 * A judge's whole reply as its score: a decimal from 0 to 1 and nothing beside it. Anything else is
 * 0, this file's rule for a scorer that measured nothing (`clampScore`), and the baseline judges a 0
 * as it judges any score. Never the number a reply STARTS with, and never
 * clamped: `8/10`, `90%` and `7` each read as a perfect 1 that way. Nor the number a reply was cut
 * off or refused after: the `1` of `1 of the 5 facts is right`.
 */
function judgedScore({ text, stopReason }: GenerateResult): number {
  if (stopReason === 'refusal' || isTruncated(stopReason)) return 0;
  const said = text.trim();
  return ZERO_TO_ONE.test(said) ? Number(said) : 0;
}

/**
 * LLM-as-judge. The judge prompt is itself a versioned artifact, so a judge change is a new
 * hash and every score it produced is re-attributable. A judge whose prompt drifts silently
 * is a measuring instrument that lies.
 */
export function llmJudge(input: {
  readonly gateway: Gateway;
  readonly judge: Prompt<{ output: string; expected: string }>;
  readonly maxTokens?: number;
}): Scorer {
  return {
    name: `llm-judge@${input.judge.hash}`,
    async score({ output, expected }) {
      const generated = await input.gateway.generate({
        messages: [
          {
            role: 'user',
            content: input.judge.render({ output, expected: expected ?? '' }),
          },
        ],
        // Same rule as every other completion ceiling here, and this one is read per SCORE: a
        // `NaN` reaches the gateway as the estimate, and an estimate that is not a number turns
        // the ambient budget off rather than exceeding it.
        maxTokens: finiteCount('llmJudge', 'maxTokens', input.maxTokens ?? 256, 1),
        ...(input.judge.system !== undefined ? { system: input.judge.system } : {}),
        ...(input.judge.model !== undefined ? { model: input.judge.model } : {}),
        // The judge prompt's hash is this scorer's NAME, and `promptHash` covers `effort` and
        // `thinking` — so dropping either measures with a judge the name does not describe.
        ...(input.judge.effort !== undefined ? { effort: input.judge.effort } : {}),
        ...(input.judge.thinking !== undefined ? { thinking: input.judge.thinking } : {}),
      });
      return judgedScore(generated);
    },
  };
}
