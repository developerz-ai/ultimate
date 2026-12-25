// The rule first, failure cases first: a pipe into `head` however a step spells it, then the text
// that only looks like one.

import { describe, expect, test } from 'bun:test';
import { pipesIntoEarlyReader, runScripts } from './early-pipe';

describe('pipesIntoEarlyReader', () => {
  test('a pipe into head, on one line, continued on the next, or through |&', () => {
    expect(pipesIntoEarlyReader('kubectl version --client | head -1')).toBe(true);
    expect(pipesIntoEarlyReader('kubectl version --client |\n  head -n 1')).toBe(true);
    expect(pipesIntoEarlyReader('kubectl version --client \\\n  | head -n 1')).toBe(true);
    expect(pipesIntoEarlyReader('seq 1000000 |& head -n 1')).toBe(true);
    expect(pipesIntoEarlyReader('printf "line # text\\n" | head -n 1')).toBe(true);
  });

  test('a command substitution is code, inside double quotes too', () => {
    expect(pipesIntoEarlyReader('x="$(git log | head -1)"')).toBe(true);
    expect(pipesIntoEarlyReader(`x="$(printf '%s\\n' "$open" | head -n 1)"`)).toBe(true);
    expect(pipesIntoEarlyReader('x="a $(echo "$(seq 9 | head -1)") b"')).toBe(true);
    // A subshell closing after an inner substitution keeps the outer one's depth.
    expect(pipesIntoEarlyReader('x="$( (echo "$(true)"); seq 1000000 | head -n 1 )"')).toBe(true);
    expect(pipesIntoEarlyReader('x="$( (echo "$(echo ok)"); yes | head -n 1)"')).toBe(true);
    // A backtick substitution is code, inside double quotes too.
    expect(pipesIntoEarlyReader('x="`seq 1000000 | head -n 1`"')).toBe(true);
    expect(pipesIntoEarlyReader('x=`seq 9 | head -1`')).toBe(true);
  });

  test('a quoted command is still the command', () => {
    expect(pipesIntoEarlyReader('yes | "head" -n 1')).toBe(true);
    expect(pipesIntoEarlyReader("yes | head'' -n 1")).toBe(true);
    expect(pipesIntoEarlyReader('echo $# | head -n 1')).toBe(true);
    expect(pipesIntoEarlyReader(`seq \${#items[@]} | head -n 1`)).toBe(true);
  });

  test('arithmetic, a case pattern, a here-string and a substitution word are read as such', () => {
    expect(pipesIntoEarlyReader('echo "$((1 | head))"')).toBe(false);
    expect(pipesIntoEarlyReader('echo $(( $(seq 9 | head -1) + 1 ))')).toBe(true);
    expect(pipesIntoEarlyReader('x="$(case x in x) yes | head -n 1;; esac)"')).toBe(true);
    expect(pipesIntoEarlyReader('cat <<<EOF\nyes | head -n 1')).toBe(true);
    expect(pipesIntoEarlyReader('printf x | $(head -n 1 commands.txt)')).toBe(false);
    expect(pipesIntoEarlyReader('printf x | `head -n 1 commands.txt`')).toBe(false);
  });

  test('a heredoc body is text, and the line after it is code again', () => {
    expect(pipesIntoEarlyReader("cat <<'EOF'\n\"\nEOF\nyes | head -n 1")).toBe(true);
    expect(pipesIntoEarlyReader('cat <<EOF\nseq 9 | head -1\nEOF\necho done')).toBe(false);
    expect(pipesIntoEarlyReader('cat <<-EOF\n\tx | head\n\tEOF\nyes | head -1')).toBe(true);
    expect(pipesIntoEarlyReader('cat <<END-OF-TEXT\nEND\nEND-OF-TEXT\nyes | head -n 1')).toBe(true);
    // An unquoted delimiter expands its body: a substitution there runs.
    expect(pipesIntoEarlyReader('cat <<EOF\n$(yes | head -n 1)\nEOF')).toBe(true);
    expect(pipesIntoEarlyReader("cat <<'EOF'\n$(yes | head -n 1)\nEOF")).toBe(false);
  });

  test('a pipe into a grep that stops at its first hit, however its flags are written', () => {
    for (const grep of ['grep -q x', 'grep -Fqx x', 'grep -E -q x', 'grep -m1 x', 'grep --quiet x'])
      expect(pipesIntoEarlyReader(`if docker logs web 2>&1 | ${grep}; then`)).toBe(true);
    expect(pipesIntoEarlyReader(`printf '%s' "$out" | grep -q 'two words'`)).toBe(true);
  });

  test('a grep that reads to the end, one over a file and one over a here-string are none', () => {
    expect(pipesIntoEarlyReader('docker logs web | grep -E x >/dev/null')).toBe(false);
    expect(pipesIntoEarlyReader('docker logs web | sed -n 1p')).toBe(false);
    expect(pipesIntoEarlyReader('grep -q x a.log || grep -q x b.log')).toBe(false);
    expect(pipesIntoEarlyReader('grep -qx x <<<"$(kind get clusters)"')).toBe(false);
  });

  test('quoted text, a comment and `||` are no pipe into head', () => {
    expect(pipesIntoEarlyReader("echo 'producer | head'")).toBe(false);
    expect(pipesIntoEarlyReader('echo "producer | head"')).toBe(false);
    expect(pipesIntoEarlyReader('echo "a \\" | head"')).toBe(false);
    expect(pipesIntoEarlyReader('# never `| head` under pipefail')).toBe(false);
    expect(pipesIntoEarlyReader('run || head -1 file')).toBe(false);
    expect(pipesIntoEarlyReader('echo \\| head')).toBe(false);
    expect(pipesIntoEarlyReader('true;# | head')).toBe(false);
    expect(pipesIntoEarlyReader('echo foo | "grep" head')).toBe(false);
    expect(pipesIntoEarlyReader(`first="\${all%%$'\\n'*}"`)).toBe(false);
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
