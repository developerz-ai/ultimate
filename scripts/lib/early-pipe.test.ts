// The rule first, failure cases first: a pipe into `head` however a step spells it, then the text
// that only looks like one.

import { describe, expect, test } from 'bun:test';
import { pipesIntoHead, runScripts } from './early-pipe';

describe('pipesIntoHead', () => {
  test('a pipe into head, on one line, continued on the next, or through |&', () => {
    expect(pipesIntoHead('kubectl version --client | head -1')).toBe(true);
    expect(pipesIntoHead('kubectl version --client |\n  head -n 1')).toBe(true);
    expect(pipesIntoHead('kubectl version --client \\\n  | head -n 1')).toBe(true);
    expect(pipesIntoHead('seq 1000000 |& head -n 1')).toBe(true);
    expect(pipesIntoHead('printf "line # text\\n" | head -n 1')).toBe(true);
  });

  test('a command substitution is code, inside double quotes too', () => {
    expect(pipesIntoHead('x="$(git log | head -1)"')).toBe(true);
    expect(pipesIntoHead(`x="$(printf '%s\\n' "$open" | head -n 1)"`)).toBe(true);
    expect(pipesIntoHead('x="a $(echo "$(seq 9 | head -1)") b"')).toBe(true);
    // A subshell closing after an inner substitution keeps the outer one's depth.
    expect(pipesIntoHead('x="$( (echo "$(true)"); seq 1000000 | head -n 1 )"')).toBe(true);
    expect(pipesIntoHead('x="$( (echo "$(echo ok)"); yes | head -n 1)"')).toBe(true);
    // A backtick substitution is code, inside double quotes too.
    expect(pipesIntoHead('x="`seq 1000000 | head -n 1`"')).toBe(true);
    expect(pipesIntoHead('x=`seq 9 | head -1`')).toBe(true);
  });

  test('a quoted command is still the command', () => {
    expect(pipesIntoHead('yes | "head" -n 1')).toBe(true);
    expect(pipesIntoHead("yes | head'' -n 1")).toBe(true);
    expect(pipesIntoHead('echo $# | head -n 1')).toBe(true);
    expect(pipesIntoHead(`seq \${#items[@]} | head -n 1`)).toBe(true);
  });

  test('arithmetic, a case pattern, a here-string and a substitution word are read as such', () => {
    expect(pipesIntoHead('echo "$((1 | head))"')).toBe(false);
    expect(pipesIntoHead('echo $(( $(seq 9 | head -1) + 1 ))')).toBe(true);
    expect(pipesIntoHead('x="$(case x in x) yes | head -n 1;; esac)"')).toBe(true);
    expect(pipesIntoHead('cat <<<EOF\nyes | head -n 1')).toBe(true);
    expect(pipesIntoHead('printf x | $(head -n 1 commands.txt)')).toBe(false);
    expect(pipesIntoHead('printf x | `head -n 1 commands.txt`')).toBe(false);
  });

  test('a heredoc body is text, and the line after it is code again', () => {
    expect(pipesIntoHead("cat <<'EOF'\n\"\nEOF\nyes | head -n 1")).toBe(true);
    expect(pipesIntoHead('cat <<EOF\nseq 9 | head -1\nEOF\necho done')).toBe(false);
    expect(pipesIntoHead('cat <<-EOF\n\tx | head\n\tEOF\nyes | head -1')).toBe(true);
    expect(pipesIntoHead('cat <<END-OF-TEXT\nEND\nEND-OF-TEXT\nyes | head -n 1')).toBe(true);
    // An unquoted delimiter expands its body: a substitution there runs.
    expect(pipesIntoHead('cat <<EOF\n$(yes | head -n 1)\nEOF')).toBe(true);
    expect(pipesIntoHead("cat <<'EOF'\n$(yes | head -n 1)\nEOF")).toBe(false);
  });

  test('quoted text, a comment and `||` are no pipe into head', () => {
    expect(pipesIntoHead("echo 'producer | head'")).toBe(false);
    expect(pipesIntoHead('echo "producer | head"')).toBe(false);
    expect(pipesIntoHead('echo "a \\" | head"')).toBe(false);
    expect(pipesIntoHead('# never `| head` under pipefail')).toBe(false);
    expect(pipesIntoHead('run || head -1 file')).toBe(false);
    expect(pipesIntoHead('echo \\| head')).toBe(false);
    expect(pipesIntoHead('true;# | head')).toBe(false);
    expect(pipesIntoHead('echo foo | "grep" head')).toBe(false);
    expect(pipesIntoHead(`first="\${all%%$'\\n'*}"`)).toBe(false);
  });
});

describe('runScripts', () => {
  test("every step's run, in jobs and in a composite action", () => {
    const workflow = {
      defaults: { run: { shell: 'bash' } },
      jobs: { a: { steps: [{ run: 'one' }, { uses: 'x' }] }, b: { steps: [{ run: 'two' }] } },
    };
    expect(runScripts(workflow)).toEqual(['one', 'two']);
    expect(runScripts({ runs: { using: 'composite', steps: [{ run: 'three' }] } })).toEqual([
      'three',
    ]);
  });

  test('a value merely keyed `run` elsewhere is no script', () => {
    const workflow = {
      env: { run: 'producer | head' },
      jobs: { a: { env: { run: 'x | head' }, steps: [{ with: { run: 'y | head' }, run: 'ok' }] } },
    };
    expect(runScripts(workflow)).toEqual(['ok']);
  });
});
