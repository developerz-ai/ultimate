// What a stopped step's finding may repeat of its children: their last line and their argv, with
// every credential cut — a finding is published (CI annotations, `--json`, a PR comment), and a
// child's text is data it never vetted. The roads that text takes: `verify-stalled-road.test.ts`.

import { describe, expect, test } from 'bun:test';
import type { StepExpiry } from './verify-deadline';
import { stepTimeoutFinding } from './verify-stalled';
import { stepStalledFinding } from './verify-stalled-idle';
import {
  holdsKnownSecret,
  inOneRun,
  knowSecretsOf,
  lineAsShown,
  redactedArgv,
  redactedPart,
  redactedText,
  redactedWords,
  shownCommandLine,
} from './verify-stalled-redact';

const ENV = {
  DATABASE_URL: 'postgres://app:pw-in-env@db/app',
  API_TOKEN: 'tok-from-env',
  HOME: '/h',
};

describe('unit · redactedText', () => {
  test('a credential by name, in a URL, behind Bearer, or as this process’s secret value is cut', () => {
    expect(redactedText('connect postgres://app:hunter2@db/app failed', {})).toBe(
      'connect postgres://app:[redacted]@db/app failed',
    );
    expect(redactedText('API_KEY=sk-live-123 next', {})).toBe('API_KEY=[redacted] next');
    expect(redactedText('bun x.ts --token abc123 --password=s3cret --port 3000', {})).toBe(
      'bun x.ts --token [redacted] --password=[redacted] --port 3000',
    );
    // A shell's word ends at a blank, and one behind a name only where the next thing starts.
    for (const word of ['alpha,bravo', 'alpha;bravo', "alpha'br avo'bravo", 'al"pha"bravo'])
      expect(redactedText(`tool --password ${word} --port 3`, {})).toBe(
        'tool --password [redacted] --port 3',
      );
    expect(redactedText('PASSWORD=alpha,bravo;charlie next', {})).toBe('PASSWORD=[redacted] next');
    expect(redactedText('{ password: alpha, port: 3 }', {})).toBe(
      '{ password: [redacted], port: 3 }',
    );
    expect(redactedText('{"password":123,"port":3}', {})).toBe('{"password":[redacted],"port":3}');
    // An argv as a program prints it.
    expect(redactedText('["tool","--password","alpha,bravo","--port","3"]', {})).toBe(
      '["tool","--password",[redacted],"--port","3"]',
    );
    expect(redactedText("[ 'tool', '--api-key',\n  'alpha', 'x' ]", {})).toBe(
      "[ 'tool', '--api-key',\n  [redacted], 'x' ]",
    );
    expect(redactedText('Authorization: Bearer eyJabc.def', {})).toBe('Authorization: [redacted]');
    expect(redactedText('header Bearer eyJabc.def sent', {})).toBe('header Bearer [redacted] sent');
    // As a printer lays JSON out, the value may stand on the next line. After a word of prose it does not.
    expect(redactedText('{\n  "password":\n    "hunter2-x",\n  "a": 1\n}', {})).toBe(
      '{\n  "password":\n    [redacted],\n  "a": 1\n}',
    );
    expect(redactedText('checking the token:\nall 12 passed', {})).toContain('all 12 passed');
    // A known secret that is only the start of a named value does not end that value.
    const env = { API_TOKEN: 'abcdef123' };
    for (const text of ['password=abcdef123-tail', 'https://u:abcdef123tail@db.test/x'])
      expect(redactedText(text, env)).not.toContain('tail');
    expect(redactedText('said abcdef123 aloud', env)).toBe('said [redacted] aloud');
    // And one that holds a named value itself is known whole.
    expect(redactedText('got token=abc;rest-of-it', { MY_SECRET: 'token=abc;rest-of-it' })).toBe(
      'got [redacted]',
    );
    // A scheme has no case, and what follows need not look like a credential: prose loses a word.
    for (const scheme of ['bearer', 'basic', 'bAsIc', 'BeaRer', 'BASIC'])
      for (const value of ['eyJabc.def', 'abcdefghijklmnop', 'auth'])
        expect(redactedText(`sent ${scheme} ${value} now`, {})).toBe(
          `sent ${scheme} [redacted] now`,
        );
    expect(redactedText('using tok-from-env now', ENV)).toBe('using [redacted] now');
  });

  test.each([
    ['starts as a flag does', 'tool --password -abc123 --port 3', 'tool --password # --port 3'],
    ['names a secret itself', 'tool --password --token abc123 x', 'tool --password # # x'],
    ['is that and an assignment', 'tool --token --password=abc x', 'tool --token # x'],
    ['is quoted in part', "tool --password='alpha'bravo --port 3", 'tool --password=# --port 3'],
    ['is quoted twice', `PASSWORD="al pha"'bravo charlie' next`, 'PASSWORD=# next'],
    ['is quoted at its end', "PASSWORD=alpha'bravo charlie' next", 'PASSWORD=# next'],
    ['has its quote doubled', "password: 'it''s mine', n: 1", 'password: #, n: 1'],
    ['has a quote in it', "password: al'pha, n: 1", 'password: #, n: 1'],
    ['is a list', 'secret=[alpha, bravo] n', 'secret=# n'],
    [
      'is an argv’s next word',
      '["--password","-abc","--port","3"]',
      '["--password",#,"--port","3"]',
    ],
    ['is that and a flag', '["--password","--token","abc","x"]', '["--password",#,#,"x"]'],
  ])('a value is cut whole where it %s', (_what, printed, shown) => {
    expect(redactedText(printed, {})).toBe(shown.replaceAll('#', '[redacted]'));
  });

  test('a secret-named assignment is found anywhere in a line, inside another one’s value too', () => {
    expect(redactedText('log: API_KEY=sk-live-123', {})).toBe('log: API_KEY=[redacted]');
    expect(redactedText('step=seed TOKEN=abc123 done', {})).toBe('step=seed TOKEN=[redacted] done');
  });

  test.each([
    ['a JSON key', '{"password": "a b\\"c","n":1}', '{"password": [redacted],"n":1}'],
    [
      'JSON in JSON',
      String.raw`"{\"apiKey\":\"a\\\"b\",\"n\":1}"`,
      String.raw`"{\"apiKey\":[redacted],\"n\":1}"`,
    ],
    [
      'an object as bun prints it',
      "{ 'x-api-key': 'a', n: 1 }",
      "{ 'x-api-key': [redacted], n: 1 }",
    ],
    ['source text', 'const token = "a"; next', 'const token = [redacted]; next'],
    ['a list and an object', 'secret: { a: ["}"], b: 2 }, n', 'secret: [redacted], n'],
    ['a map', 'Map { "token" => "a" }', 'Map { "token" => [redacted] }'],
    [
      'a value of three lines',
      'password="a\nb\nc" n',
      'password=[redacted]\n[redacted]\n[redacted] n',
    ],
    ['one that never closes', 'password="a\nb', 'password=[redacted]\n[redacted]'],
    ['no value', 'the password: \nnext', 'the password: \nnext'],
    ['a name that hides nothing', '{"path": "a", "n": [1]}', '{"path": "a", "n": [1]}'],
  ])('%s', (_name, printed, shown) => {
    expect(redactedText(printed, {})).toBe(shown);
  });

  test('a key is cut from its first line to its last, in as many lines, whole or cut short', () => {
    const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIa\nMIIb\n-----END RSA PRIVATE KEY-----';
    const cut = '[redacted]\n[redacted]\n[redacted]\n[redacted]';
    expect(redactedText(`one\n${key}\ntwo`, {})).toBe(`one\n${cut}\ntwo`);
    expect(redactedText('one\n-----BEGIN PRIVATE KEY-----\nMIIa', {})).toBe(
      'one\n[redacted]\n[redacted]',
    );
    // One line of a key this process holds, wherever it stands; a short one would match anywhere.
    const env = { SIGNING_KEY: 'first-line-of-the-key\nshort\n' };
    expect(redactedText('3 | first-line-of-the-key, short', env)).toBe('3 | [redacted], short');
  });

  test('no line is let through for what it looks like: a file’s name, a crash, a verdict', () => {
    const env = { API_TOKEN: 'tok-from-env' };
    for (const line of [
      'src/tok-from-env.test.ts:',
      '✗ tok-from-env.test.ts (worker crashed: SIGKILL)',
    ]) {
      expect(redactedText(line, env)).toBe(line.replace('tok-from-env', '[redacted]'));
    }
    expect(redactedText('password="a\n(pass) b [1ms]\nsrc/c.test.ts:\nd" n', {})).toBe(
      'password=[redacted]\n[redacted]\n[redacted]\n[redacted] n',
    );
  });

  test('a line read raw is shown as the whole text has it, and as cut where two read alike', () => {
    const raw = '\u001b[1mone\u001b[0m\n(fail) two\npassword="\n(fail) two\n"\nlast token=a  ';
    const shown = lineAsShown(raw, redactedText(raw, {}));
    expect(['one', '(fail) two', 'last token=a'].map(shown)).toEqual([
      'one',
      '[redacted]',
      'last token=[redacted]',
    ]);
  });

  test('a megabyte of one word costs what any other megabyte does', () => {
    // 100,000 characters of `a.` took 30 s: each rule read the word again from every dot in it.
    const pieces = [
      'a.',
      'a:',
      'token:[',
      'token:"',
      '\\',
      '--token ',
      '--token -',
      'token=-"',
      '//',
    ];
    for (const piece of pieces) {
      expect(redactedText(piece.repeat(1_000_000 / piece.length), {})).not.toBe('');
    }
  });

  test('an argv is cut per argument: a value of several words is hidden whole', () => {
    expect(redactedArgv(['tool', '--password', 'two words here', '--port', '3'])).toBe(
      'tool --password [redacted] --port 3',
    );
    expect(redactedArgv(['tool', '--password=two words', 'API_KEY=a b'])).toBe(
      'tool --password=[redacted] API_KEY=[redacted]',
    );
    expect(redactedArgv(['bun', 'test', './a.test.ts'])).toBe('bun test ./a.test.ts');
  });

  test('a word with no credential in it stays the very word, to be run again as it was', () => {
    const words = ['printf', '\u001b[31mred\u001b[0m\n', '', ' a  b '];
    expect(redactedWords(words)).toEqual(words);
    // One line for a reader has no colour.
    expect(redactedArgv(words.slice(0, 2))).toBe('printf red\n');
  });

  test('a scheme or a secret-named header in one argument hides the credential in the next', () => {
    expect(redactedArgv(['curl', '-H', 'Bearer', 'tok-1'])).toBe('curl -H Bearer [redacted]');
    expect(redactedArgv(['tool', 'basic', 'dXNlcjpwdw=='])).toBe('tool basic [redacted]');
    expect(redactedArgv(['tool', 'TOKEN', 'tok-2'])).toBe('tool TOKEN [redacted]');
    // `Authorization:` alone: its value is the next argument, scheme and all.
    expect(redactedArgv(['curl', '-H', 'Authorization:', 'Bearer', 'tok-3'])).toBe(
      'curl -H Authorization: [redacted] [redacted]',
    );
    expect(redactedArgv(['curl', '-H', 'Authorization: Bearer', 'tok-4'])).toBe(
      'curl -H Authorization: [redacted] [redacted]',
    );
    expect(redactedArgv(['curl', '-H', 'Authorization:', 'Bearer tok-5'])).toBe(
      'curl -H Authorization: [redacted]',
    );
    // A word that only looks like neither is left alone.
    expect(redactedArgv(['bun', 'test', 'bearer.test.ts', './a.test.ts'])).toBe(
      'bun test bearer.test.ts ./a.test.ts',
    );
  });

  test('a command line with no argument boundaries is shown as its program alone', () => {
    // procfs: NUL-separated, so each argument is known.
    expect(shownCommandLine('tool\0--password\0two words\0', true)).toBe(
      'tool --password [redacted]',
    );
    // `ps`: one line, where `--password two words` cannot be told from two arguments.
    expect(shownCommandLine('/usr/bin/tool --password two words', false)).toBe('/usr/bin/tool …');
  });

  test('text with no credential is left as printed', () => {
    const line = '(fail) user signs in [12.00ms] at ./apps/web/a.test.ts:4 error: expected 1';
    expect(redactedText(line, ENV)).toBe(line);
    // A short secret-named value (a flag) would match everywhere: never searched for.
    expect(redactedText('port 3000 ok', { SECRET_PORT: '3000' })).toBe('port 3000 ok');
  });
});

const expiry = (command: readonly string[]): StepExpiry => ({
  // As the guard hands it over (`verify-deadline.ts`).
  killed: [{ pid: 7, command: redactedArgv(command) }],
  inFlight: [{ command }],
});

describe('unit · output that ends where it was cut off', () => {
  test.each([
    ['a URL before its host', 'dial postgres://u:hunter', 'dial #'],
    ['the start of a value this process knows', 'using tok-from-', 'using #'],
    ['the start of one of several words', 'said two words', 'said #'],
    ['a known value and the start of the next', 'tok-from-env tok-', '# #'],
    ['a word', 'expected 2, received 3', 'expected 2, received #'],
    ['a whole line', 'expected 2, received 3\n', 'expected 2, received 3\n'],
  ])('%s', (_what, printed, shown) => {
    const env = { ...ENV, APP_SECRET: 'two words long' };
    expect(redactedPart(printed, env)).toBe(shown.replaceAll('#', '[redacted]'));
  });
});

describe('unit · what a child was started with', () => {
  /** As a gate's run has it: nothing here is known to the test after it. */
  const known = (argv: readonly string[], printed: string): Promise<string> =>
    inOneRun(async () => {
      knowSecretsOf(undefined, argv);
      return redactedText(printed);
    });

  test.each([
    ['a flag', ['tool', '--token', 'argv-one']],
    ['a flag with =', ['tool', '--token=argv-one']],
    ['a variable', ['env', 'API_KEY=argv-one', 'tool']],
    ['a header', ['curl', '-H', 'Authorization: Bearer argv-one']],
    ['a scheme and the next word', ['curl', '-H', 'Authorization:', 'bearer argv-one']],
    ['a line for a shell', ['sh', '-c', "tool --password 'argv-one' --port 3"]],
    ['a value of another flag', ['tool', '--define=API_TOKEN=argv-one']],
  ])('the value of %s is cut wherever it stands', async (_what, argv) => {
    expect(await known(argv, 'argv-one was refused')).toBe('[redacted] was refused');
  });

  test('a value of a few letters is not looked for, and a word that is no value is not one', async () => {
    expect(await known(['tool', '--token', 'abc', '--port', '300000'], 'abc 300000')).toBe(
      'abc 300000',
    );
  });

  test('is known to its own run and to every step of it, and to nothing after it', async () => {
    const env = { API_TOKEN: 'env-of-one-run' };
    const said = 'env-of-one-run';
    const other = Promise.withResolvers<void>();
    const beside = inOneRun(async () => {
      await other.promise;
      return redactedText(said);
    });
    await inOneRun(async () => {
      await Promise.resolve().then(() => knowSecretsOf(env));
      expect(redactedText(said)).toBe('[redacted]');
      expect(holdsKnownSecret(said)).toBe(true);
      other.resolve();
      expect(await beside).toBe(said);
    });
    expect(redactedText(said)).toBe(said);
  });
});

describe('unit · a stopped step’s finding repeats no credential', () => {
  const argv = ['bun', 'run', 'seed.ts', '--token', 'argv-secret-1'];

  test('X_VERIFY_STEP_STALLED: neither its cause nor its meta', () => {
    const finding = stepStalledFinding(
      'unit',
      { idleMs: 1_000, quietMs: 1_200 },
      expiry(argv),
      'x verify',
    );
    expect(JSON.stringify(finding)).not.toContain('argv-secret-1');
    expect(finding.cause).toContain('its children had printed nothing at all');
    expect((finding.meta as { killed: { command: string }[] }).killed[0]?.command).toBe(
      'bun run seed.ts --token [redacted]',
    );
  });

  test('X_VERIFY_STEP_TIMEOUT: neither its cause nor its meta', () => {
    const finding = stepTimeoutFinding(
      'unit',
      { ms: 1_000, declaredMs: 1_000 },
      expiry(argv),
      'x verify',
    );
    expect(JSON.stringify(finding)).not.toContain('argv-secret-1');
  });

  test('the stuck file is one rooted argv word, the same rule as the timeout’s', () => {
    const output = 'apps/web/a b.test.ts:\n';
    const finding = stepStalledFinding(
      'unit',
      { idleMs: 1_000, quietMs: 1_200 },
      { killed: [], inFlight: [{ command: ['bun', 'test', 'apps/web/a b.test.ts'], output }] },
      'x verify',
    );
    expect(finding.fix).toStartWith("bun test './apps/web/a b.test.ts'");
  });
});
