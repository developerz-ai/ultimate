// `workflow-if.ts`: the `if:` subset ci.yml writes, read the way GitHub reads it for one event — and
// undefined, never a guess, for anything outside it.

import { describe, expect, test } from 'bun:test';
import { expr } from './ci-workflow-read';
import { evaluateIf } from './workflow-if';

const PUSH_MAIN = { 'github.event_name': 'push', 'github.ref': 'refs/heads/main' };
const PULL = { 'github.event_name': 'pull_request', 'github.ref': 'refs/pull/7/merge' };

describe('unit · workflow-if', () => {
  test('equality, disjunction and the precedence of && over ||', () => {
    const proof =
      "(github.event_name == 'push' && github.ref == 'refs/heads/main') || github.event_name == 'pull_request'";
    expect(evaluateIf(proof, PUSH_MAIN)).toBe(true);
    expect(evaluateIf(proof, PULL)).toBe(true);
    expect(evaluateIf(proof, { ...PUSH_MAIN, 'github.ref': 'refs/heads/next' })).toBe(false);
    expect(
      evaluateIf(
        "github.event_name == 'push' || github.event_name == 'pull_request' && false",
        PUSH_MAIN,
      ),
    ).toBe(true);
  });

  // The shape a substring test let through: it names `pull_request` and still skips every one.
  test('a main-ref guard around the pull_request arm is false on a pull request', () => {
    const narrowed =
      "github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'pull_request')";
    expect(evaluateIf(narrowed, PUSH_MAIN)).toBe(true);
    expect(evaluateIf(narrowed, PULL)).toBe(false);
  });

  test('an unset output is empty, status functions answer a healthy run, an expression is unwrapped', () => {
    const gated = expr("!cancelled() && needs.tested.outputs.tested != 'true'");
    expect(evaluateIf(gated, PULL)).toBe(true);
    expect(evaluateIf(gated, { ...PULL, 'needs.tested.outputs.tested': 'true' })).toBe(false);
    expect(evaluateIf('', PULL)).toBe(true);
  });

  test('a number is compared as the context writes it', () => {
    const first = "github.event_name == 'pull_request' && github.run_attempt == 1";
    const pull = { 'github.event_name': 'pull_request' };
    expect(evaluateIf(first, { ...pull, 'github.run_attempt': '1' })).toBe(true);
    expect(evaluateIf(first, { ...pull, 'github.run_attempt': '2' })).toBe(false);
  });

  // GitHub: false, 0, -0, '' and null are falsy, and two types that differ are compared as numbers.
  test('the number zero is false, and the text of one is not', () => {
    expect([evaluateIf('0', {}), evaluateIf('!0', {}), evaluateIf('1', {})]).toEqual([
      false,
      true,
      true,
    ]);
    expect([evaluateIf("'0'", {}), evaluateIf('a.b', { 'a.b': '0' })]).toEqual([true, true]);
    expect([evaluateIf('a.b == 0', {}), evaluateIf('a.b == 0', { 'a.b': 'x' })]).toEqual([
      true,
      false,
    ]);
    expect([evaluateIf('true == 1', {}), evaluateIf("true == 'true'", {})]).toEqual([true, false]);
  });

  // GitHub: `&&` and `||` answer one of their operands, and brackets answer what is in them.
  test('a value in brackets stays its value, and so does the operand a chain ends on', () => {
    expect([evaluateIf('(2) == 1', {}), evaluateIf('(2) == 2', {})]).toEqual([false, true]);
    expect(evaluateIf("(github.ref) == 'x'", { 'github.ref': 'x' })).toBe(true);
    expect([evaluateIf('(1 && 2) == 2', {}), evaluateIf('(0 && 2) == 0', {})]).toEqual([
      true,
      true,
    ]);
    expect([evaluateIf("(a.b || 'x') == 'x'", {}), evaluateIf('(3 || 2) == 3', {})]).toEqual([
      true,
      true,
    ]);
    expect(evaluateIf('0 || 0', {})).toBe(false);
  });

  test('outside the subset is undefined: a function it does not know, a bad parenthesis, a stray token', () => {
    expect(evaluateIf("contains(github.ref, 'main')", PULL)).toBeUndefined();
    expect(evaluateIf("(github.event_name == 'push'", PULL)).toBeUndefined();
    expect(evaluateIf("github.event_name == 'push' )", PULL)).toBeUndefined();
    expect(evaluateIf('github.event_name >= 1', PULL)).toBeUndefined();
  });
});
