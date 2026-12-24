/**
 * Every text this package shortens is still text afterwards. A cut through an emoji leaves half a
 * surrogate pair, which `jsonb` refuses: the run was paid for and its transcript could not be
 * stored. One case per clip, at every offset round the limit, so a pair always straddles it once.
 */

import { describe, expect, test } from 'bun:test';
import { jsonbRefusal, UltimateError, userActor } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { sealTranscript } from './agent-continue';
import { toolResultTurn } from './agent-transcript';
import { detailScreen } from './error-body';
import { inProcessTool } from './in-process-tool';
import { chunkDocument } from './rag';
import { asProjectableAction, OWN_CAUSE_CHARS, runLlmToolCall } from './tools';
import { ZERO_USAGE } from './wire';

const stored = (value: unknown): string | undefined => jsonbRefusal(JSON.stringify(value));
/** Emoji alone, and emoji shifted by one unit: whichever parity the limit has, one is split. */
const faces = (count: number): readonly string[] => ['😀'.repeat(count), `a${'😀'.repeat(count)}`];

describe('a clipped text is still storable', () => {
  test('a tool result cut at maxToolResultChars, in the transcript that carries it', () => {
    for (const content of faces(100)) {
      for (const chars of [50, 51]) {
        const turn = toolResultTurn([{ toolUseId: 'c1', content }], chars, []);
        const binding = { agent: 'a@1', model: 'm', tools: [], org: null };
        const handle = sealTranscript(binding, { messages: [turn], turns: 1, usage: ZERO_USAGE });
        expect(stored(handle)).toBeUndefined();
        // The marker counts what is really missing, the unit given up for the pair included.
        const text = JSON.stringify(turn);
        const kept = (text.match(/😀/g) ?? []).length * 2 + (content.startsWith('a') ? 1 : 0);
        expect(text).toContain(`[truncated: ${content.length - kept} more characters]`);
      }
    }
  });

  test("an in-process tool's own refusal, its cause cut at OWN_CAUSE_CHARS", async () => {
    for (const id of faces(OWN_CAUSE_CHARS)) {
      const tool = inProcessTool({
        name: 'find',
        description: 'Find one',
        input: t.object({}),
        execute: () => {
          throw new UltimateError({ code: 'X_FACE_NOT_FOUND', cause: id, fix: 'find()' });
        },
      });
      const call = { id: 'c1', name: 'find', input: {} };
      const result = await runLlmToolCall(
        [asProjectableAction(tool)],
        call,
        userActor({ id: 'u' }),
      );
      expect(result.isError).toBe(true);
      // Parsed first: the refusal is JSON text, where half a pair hides as an escape.
      const refusal: unknown = JSON.parse(result.content);
      expect(JSON.stringify(refusal)).toContain('😀…');
      expect(stored(refusal)).toBeUndefined();
    }
  });

  test("a provider's failure body, cut before it becomes a cause", () => {
    for (const body of faces(400)) expect(stored(detailScreen('key')(body))).toBeUndefined();
  });

  test('a chunk of a word longer than the budget, and no character lost between two chunks', () => {
    for (const word of faces(200)) {
      for (const size of [1, 7]) {
        const chunks = chunkDocument({ id: 'd', text: word, size, overlap: 0 });
        expect(chunks.length).toBeGreaterThan(1);
        for (const chunk of chunks) expect(stored(chunk.text)).toBeUndefined();
        expect(chunks.map((chunk) => chunk.text).join('')).toBe(word);
      }
    }
  });
});
