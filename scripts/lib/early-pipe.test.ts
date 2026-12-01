// The rule first, failure cases first: a pipe into `head` however a step spells it, then the text
// that only looks like one.

import { describe, expect, test } from 'bun:test';
import { pipesIntoHead, runScripts } from './early-pipe';

describe('pipesIntoHead', () => {
  test('a pipe into head, on one line or continued on the next', () => {
    expect(pipesIntoHead('kubectl version --client | head -1')).toBe(true);
    expect(pipesIntoHead('kubectl version --client |\n  head -n 1')).toBe(true);
    expect(pipesIntoHead('kubectl version --client \\\n  | head -n 1')).toBe(true);
    expect(pipesIntoHead('x="$(git log | head -1)"')).toBe(true);
    expect(pipesIntoHead(`x="$(printf '%s\\n' "$open" | head -n 1)"`)).toBe(true);
    // Double quotes are read as code: a substitution inside them may nest quotes of its own.
    expect(pipesIntoHead('echo "producer | head"')).toBe(true);
  });

  test('single-quoted text, a comment and `||` are no pipe into head', () => {
    expect(pipesIntoHead("echo 'producer | head'")).toBe(false);
    expect(pipesIntoHead('# never `| head` under pipefail')).toBe(false);
    expect(pipesIntoHead('run || head -1 file')).toBe(false);
    expect(pipesIntoHead(`first="\${all%%$'\\n'*}"`)).toBe(false);
  });
});

describe('runScripts', () => {
  test('every run string, in jobs and in a composite action, and nothing else', () => {
    const workflow = {
      defaults: { run: { shell: 'bash' } },
      jobs: { a: { steps: [{ run: 'one' }, { uses: 'x' }] }, b: { steps: [{ run: 'two' }] } },
    };
    expect(runScripts(workflow)).toEqual(['one', 'two']);
    expect(runScripts({ runs: { using: 'composite', steps: [{ run: 'three' }] } })).toEqual([
      'three',
    ]);
  });
});
