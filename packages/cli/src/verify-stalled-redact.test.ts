// What a stopped step's finding may repeat of its children: their last line and their argv, with
// every credential cut — a finding is published (CI annotations, `--json`, a PR comment), and a
// child's text is data it never vetted. What a run of the gate knows: `verify-stalled-known.test.ts`;
// the roads that text takes: `verify-stalled-road.test.ts`.

import { describe, expect, test } from 'bun:test';
import type { StepExpiry } from './verify-deadline';
import { stepTimeoutFinding } from './verify-stalled';
import { stepStalledFinding } from './verify-stalled-idle';
import {
  credentialInText,
  lineAsShown,
  redactedArgv,
  redactedPart,
  redactedText,
  redactedWords,
  shownCommandLine,
  withoutGap,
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
    expect(redactedText('header Bearer eyJabc.def sent', {})).toBe('header Bearer [redacted] sent');
    // A known secret that is only a part of a value does not end that value.
    const env = { API_TOKEN: 'abcdef123' };
    for (const text of [
      'password=abcdef123-tail',
      'https://u:abcdef123tail@db.test/x',
      'Bearer abcdef123tail',
    ])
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

  test('each rule reads what was printed: a known value takes no name away from another', () => {
    for (const [value, printed, shown] of [
      ['password', 'password: hunter-two', '[redacted]: [redacted]'],
      ['password', 'a password: hunter-two\nnext', 'a [redacted]: [redacted]\nnext'],
      ['bearer', 'sent bearer hunter-two on', 'sent [redacted] [redacted] on'],
      ['postgres', 'postgres://postgres:hunter-two@db', '[redacted]://[redacted]:[redacted]@db'],
      ['PRIVATE', '-----BEGIN PRIVATE KEY-----\nhunter-two\n-----END PRIVATE KEY-----', undefined],
      // Nor does a rule leave half of a known value that it cut in two.
      ['a Bearer hunter two', 'said a Bearer hunter two', 'said [redacted]'],
    ] as const) {
      const text = redactedText(printed, { MY_SECRET: value });
      expect(text).toBe(shown ?? '[redacted]\n[redacted]\n[redacted]');
    }
  });

  test('a value is known as it is printed: alone, without its scheme or its blanks, in a URL or a form', () => {
    for (const [value, printed, shown] of [
      ['tok-from-env\n', 'using tok-from-env now', 'using [redacted] now'],
      ['Bearer tok-from-env', 'using tok-from-env now', 'using [redacted] now'],
      ['a/b+c d&e', 'GET /x?q=a%2Fb%2Bc%20d%26e&n=1', 'GET /x?q=[redacted]&n=1'],
      // As a form writes it (`URLSearchParams`): a blank is a `+` there, and `!` is not itself.
      ['two words!', 'sent q=two+words%21&n=1', 'sent q=[redacted]&n=1'],
      // A character of two halves is one to a URL.
      ['tok-\u{1f600}-en', 'GET /x?q=tok-%F0%9F%98%80-en', 'GET /x?q=[redacted]'],
      // One that is no text to a URL is known as it is.
      ['tok-\ud800-half', 'using tok-\ud800-half now', 'using [redacted] now'],
      ['        ', 'indented:\n        now', 'indented:\n        now'],
      // What is left of it is a word: that is not looked for.
      ['Bearer abcde', 'abcde', 'abcde'],
    ] as const)
      expect(redactedText(printed, { API_TOKEN: value })).toBe(shown);
  });

  test('a value that overlaps itself is hidden whole, and one on each line is hidden there', () => {
    const env = { API_TOKEN: 'abcabcab' };
    // One that begins inside another: its end was shown.
    expect(redactedText('said abcabcabcab, abcabcabcabcabcab.', env)).toBe(
      'said [redacted], [redacted].',
    );
    expect(redactedText('token-1\ntoken-1\n\ntoken-1', { API_TOKEN: 'token-1' })).toBe(
      '[redacted]\n[redacted]\n\n[redacted]',
    );
  });

  test('the password of a URL in the environment is known alone, once it is too long to be a word', () => {
    const long = 'aLongRandom%2BPassword';
    const env = { DATABASE_URL: `postgres://app:${long}@db/app`, CACHE: 'redis://:postgres@db' };
    expect(redactedText(`auth as aLongRandom+Password, sent ${long}`, env)).toBe(
      'auth as [redacted], sent [redacted]',
    );
    expect(redactedText('postgres is ready', env)).toBe('postgres is ready');
  });

  // All that is asked of the line below a credential, in one place: does it hold more of the value?
  test.each([
    // YAML, a bare name before a `:`: the first line below that says anything decides.
    ['a list', 'credentials:\n- alpha', true],
    ['a list, deeper in, a blank line above it', 'credentials:\n\n  - alpha', true],
    ['a list below a comment', 'credentials:\n# two of them\n  - alpha', true],
    ['a list whose items begin a line later', 'credentials:\n-\n  alpha', true],
    ['a map', 'credentials: # both\n  user: alpha', true],
    ['a map indented with a tab', 'credentials:\n\talpha', true],
    ['a block', 'password: |\n  alpha', true],
    ['a block with its indentation', 'password: |2\n    alpha', true],
    ['a folded block with no last newline', 'password: >-\r\n\r\n  alpha', true],
    ['a text that goes on', 'password: bravo\n  alpha', true],
    ['a text that ends on a comma', 'password: bravo,\n  alpha', true],
    ['a text under a tag', 'password: !!str\n  alpha', true],
    ['a quote that is doubled', "password: 'it''s'\n  alpha", true],
    ['a quoted name with a block', '"password": |2\n  alpha', true],
    ['a quoted name with a list', '"credentials":\n  - bravo\n  - alpha', true],
    ['a stack below a message', 'error: bad token: bravo\n    at alpha', true],
    ['the next key', 'password: bravo\nalpha: 1', false],
    ['the next key after a blank line', 'password: bravo\n\nalpha: 1', false],
    ['a quoted text and the next key, deeper in', '  password: "bravo" # it\n  alpha: 1', false],
    ['nothing behind the name, and prose', 'password:\nok alpha', false],
    ['a line of dashes', '--- token:\n----- alpha', false],
    // JSON and what prints like it: a quote or a bracket says so on the line itself.
    ['the next member', '  "password": "bravo",\n  "alpha": 1', false],
    ['the next member after a number', '  "password": 12,\n  "alpha": 1', false],
    ['the next member after none', '  "password": null,\n  "alpha": 1', false],
    ['the next member after a list', '  "cookies": ["bravo"],\n  "alpha": 1', false],
    ['the end of the object', '  "password": "bravo"\n  }, alpha', false],
    ['an object as bun prints it', "{\n  password: 'bravo',\n  alpha: 1", false],
    ['a list, no deeper in', '"cookies": [\n"alpha"\n]', true],
    ['an object on the line below', '"credentials":\n{\n"alpha": 1', true],
    // .env, TOML and INI: `=`, and only a quote or a bracket goes on.
    ['the next variable', 'API_KEY=bravo\nalpha=1', false],
    ['nothing behind the name, and an indented line', 'API_TOKEN=\n  alpha', false],
    ['a variable of two lines', 'API_KEY="bravo\nalpha"', true],
    ['a text of several lines in TOML', 'password = """\nalpha\n"""', true],
    ['the same with the other quote', "password = '''\nalpha\n'''", true],
    ['a list in TOML', 'cookies = [\n"alpha"]', true],
    ['the next key in TOML', 'password = "bravo"\nalpha = 1', false],
    // A shell's trace.
    ['the next command', '+ password=bravo\n+ alpha', false],
    ['a flag and the next command', "+ tool --token 'bravo'\n+ alpha", false],
    ['a value of two lines', "+ password='bravo\nalpha'", true],
    ['a value as bash spells it', "+ password=$'bravo\\n'\nalpha", true],
    ['a command that goes on', '+ tool --token \\\n alpha', true],
  ])('below: %s', (_what, printed, more) => {
    const [first = '', ...below] = redactedText(`ok\n${printed}\nlast`, {}).split('\n');
    const text = below.join('\n');
    expect([first, text.includes('bravo')]).toEqual(['ok', false]);
    expect(text.includes('alpha')).toBe(!more);
    expect(text.includes('last')).toBe(!more);
    expect(text.includes('[the rest is not shown: ')).toBe(more);
  });

  // Where a value ends only its own language says, a shell's or JSON's or a printer's: none is read.
  test.each([
    ['a variable', 'API_KEY=sk-live-123 next', 'API_KEY=#'],
    ['a variable inside another value', 'log: step=seed TOKEN=abc done', 'log: step=seed TOKEN=#'],
    ['a flag', 'x --port 3 --token abc123 --note a', 'x --port 3 --token #'],
    ['a flag and a value like one', 'tool --password -abc123 --port 3', 'tool --password #'],
    ['two flags', 'tool --password --token abc123 x', 'tool --password #'],
    ['a quote behind another', `tool --password 'al pha'"bravo charlie" x`, 'tool --password #'],
    ['a quote inside a word', "tool --password=alpha'bravo charlie' x", 'tool --password=#'],
    ['a quote that is doubled', "password: 'it''s mine', n: 1", 'password: #'],
    ['a header', 'Authorization: Bearer eyJabc.def', 'Authorization: #'],
    ['a JSON key', '{"n":1,"password":"a [b","m":{}}', '{"n":1,"password":#'],
    ['an object as bun prints it', "{ 'x-api-key': 'a', n: 1 }", "{ 'x-api-key': #"],
    ['a map', 'Map { "token" => "a" }', 'Map { "token" => #'],
    ['an argv as a program prints it', '["tool","--password","a","3"]', '["tool","--password",#'],
  ])('behind the name of %s the rest of the line is hidden', (_what, printed, shown) => {
    expect(redactedText(`one\n${printed}\ntwo`, {})).toBe(
      `one\n${shown.replace('#', '[redacted]')}\ntwo`,
    );
  });

  test('a value on the next line, or each on its own, is hidden there', () => {
    expect(redactedText('{\n  "password":\n    "a",\n  "n": 1\n}', {})).toBe(
      '{\n  "password":\n    [redacted]\n  "n": 1\n}',
    );
    const argv = "[\n  '--api-key',\n  '--token',\n  'a',\n  'x'\n]";
    expect(redactedText(argv, {})).toBe("[\n  '--api-key',\n  [redacted]\n  [redacted]\n  'x'\n]");
  });

  // Where such a value ends is not asked, so what is below it may be the rest of it.
  test.each([
    ['a quoted text', 'password="a\nb"'],
    ['the second of two', `tool --password 'a'"b\nc"`],
    ['a quote inside a word', "PASSWORD=a'b\nc'"],
    ['an escaped quote', 'password="a\\"\nb"'],
    ['a quote in a quote', `password="it's" 'a\nb'`],
    ['a line that goes on', 'tool --password a\\\nb'],
    ['a list, its values no deeper in', '"cookies": [\n"a",\n"b"\n]'],
    ['an object', '  "password": {\n    "a": "b"\n  }'],
    ['a bracket in a quote and one that is open', 'secret: ["a]",\n"b"]'],
    ['two kinds of brackets', 'secret: [f(a],\n"b")'],
    ['a block in YAML', 'token: |\n a\n b'],
    ['one that never closes', 'token: "a\nb'],
    ['a quote that was open before', '{"log":"{\\"token\\":\\"a\\"}"}\nb'],
  ])('after %s nothing more of the output is shown, and one line says so', (_what, value) => {
    const raw = `one\n${value}\n\ntwo\nlast`;
    const shown = redactedText(raw, {});
    const [first, name, notice, ...rest] = shown.split('\n');
    expect([first, name]).toEqual([
      'one',
      expect.stringMatching(/^[^ab]*[A-Za-z"\\-]+.*\[redacted\]$/),
    ]);
    expect(notice).toStartWith('[the rest is not shown: ');
    // As many lines as there were, for who reads the raw ones beside them; a reader is given none.
    expect(rest.join('')).toBe('');
    expect(shown.split('\n')).toHaveLength(raw.split('\n').length);
    expect(withoutGap(`${shown}\nother output`)).toBe(
      `one\n${name ?? ''}\n${notice ?? ''}\nother output`,
    );
  });

  test('nothing is said to be left out where nothing was', () => {
    expect(redactedText('one\npassword="a\n\n', {})).toBe('one\npassword=[redacted]\n\n');
  });

  test.each([
    ['no value', 'the password: \nnext'],
    ['prose above a line', 'checking the token:\nall 12 passed'],
    ['a name that hides nothing', '{"path": "a", "n": [1]}'],
  ])('%s hides nothing', (_what, printed) => {
    expect(redactedText(printed, {})).toBe(printed);
  });

  test('a key is cut from its first line to its last, in as many lines, whole or cut short', () => {
    const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIa\nMIIb\n-----END RSA PRIVATE KEY-----';
    const cut = '[redacted]\n[redacted]\n[redacted]\n[redacted]';
    expect(redactedText(`one\n${key}\ntwo`, {})).toBe(`one\n${cut}\ntwo`);
    // Cut short it is open like any other value: nothing tells where it ends.
    expect(redactedText('one\n-----BEGIN PRIVATE KEY-----\nMIIa\ntwo', {})).toMatch(
      /^one\n\[redacted\]\n\[the rest is not shown: .*\]\n$/,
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
    expect(redactedText('password="a\n(pass) b [1ms]\nsrc/c.test.ts:\nd" n', {})).toMatch(
      /^password=\[redacted\]\n\[the rest .*\]\n\n$/,
    );
  });

  test('a line read raw is shown as the whole text has it, and as cut where two read alike', () => {
    const raw = '\u001b[1mone\u001b[0m\n(fail) two\npassword="\n(fail) two\n"\nlast token=a  ';
    const shown = lineAsShown(raw, redactedText(raw, {}));
    expect(['one', '(fail) two', 'last token=a', ''].map(shown)).toEqual([
      'one',
      // Below a value that is open: gone from the text, and hidden here.
      '[redacted]',
      '[redacted]',
      '',
    ]);
    const cut = lineAsShown('a token=b c\n(fail) d', redactedText('a token=b c\n(fail) d', {}));
    expect(['a token=b c', '(fail) d'].map(cut)).toEqual(['a token=[redacted]', '(fail) d']);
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
      '-u ',
      '-u a:',
      '-u',
      '@-u',
      'docker -u a:b\n',
      'token=-"',
      'token:"\\',
      'token:[\n  ',
      'token:"a" ',
      'token:"a"\n',
      'token:>',
      'token: a\n\n#\n',
      'token:\n',
      'token: "" ',
      '//',
    ];
    for (const piece of pieces) {
      expect(redactedText(piece.repeat(1_000_000 / piece.length), {})).not.toBe('');
    }
    expect(redactedText(`-u ${'\\'.repeat(1_000_000)}`, {})).toStartWith('-u ');
  });

  test('an argv is cut per argument: a value of several words is hidden whole', () => {
    expect(redactedArgv(['tool', '--password', 'two words here', '--port', '3'])).toBe(
      'tool --password [redacted] --port 3',
    );
    expect(redactedArgv(['tool', '--password=two words', 'API_KEY=a b'])).toBe(
      'tool --password=[redacted] API_KEY=[redacted]',
    );
    expect(redactedArgv(['env', 'API_KEY=a\nb', '--password', 'c\nd', 'x'])).toBe(
      'env API_KEY=[redacted] --password [redacted] x',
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

  test('the password behind the name that `-u` gives is cut, as an argument and in a line', () => {
    for (const flag of ['-u', '--user', '-sSfu', '-U', '--proxy-user'])
      expect(redactedArgv(['curl', flag, 'me:hunter two', 'https://x.test'])).toBe(
        `curl ${flag} me:[redacted] https://x.test`,
      );
    // Where one ends in a line only a shell knows.
    for (const [line, shown] of [
      ['+ curl -u me:hunter2 https://x.test\nok', '+ curl -u me:[redacted]\nok'],
      ["curl --user 'me:hunter two' https://x.test\nok", "curl --user 'me:[redacted]\nok"],
      ['["curl","-u","me:hunter2"]\nok', '["curl","-u","me:[redacted]\nok'],
    ] as const)
      expect(redactedText(line, {})).toBe(shown);
    // A name alone and a date's format are no credential.
    for (const words of [
      ['curl', '-u', 'me', 'https://x.test'],
      ['date', '-u', '+%H:%M'],
    ]) {
      expect(redactedWords(words)).toEqual(words);
      expect(credentialInText(['sh', '-c', words.join(' ')])).toBe(false);
    }
    expect(credentialInText(['sh', '-c', 'curl -u me:hunter2 https://x.test'])).toBe(true);
  });

  test.each([
    [['curl', '-u'], '1000:', '1000'],
    [['curl', '--proxy-user'], 'admin:', 'admin'],
    [['curl', '-u'], '+4912:', 'hunter2'],
    [['curl', '-u'], ':', 'hunter2'],
    [['curl'], '--user=me:', 'hunter2'],
    [['curl'], '-ume:', 'hunter2'],
    [['curl'], '-sSfume@x.test:', 'hunter2'],
    // An image is a program of its own, and nobody can say which word is one.
    [['docker', 'run', '--rm', 'curlimages/curl', '-u'], '1000:', '1000'],
    [['docker', 'run', '-v', '/a:/b', '-u'], '1000:', '1000'],
    [['docker', 'run', '--env=T=$(curl', '-u'], 'me:', 'hunter2'],
  ])('a password reads like a group and is cut all the same: %p %s', (before, name, password) => {
    const argv = [...before, `${name}${password}`, 'last'];
    expect(redactedArgv(argv)).toBe([...before, `${name}[redacted]`, 'last'].join(' '));
    expect(redactedText(`+ ${argv.join(' ')}`, {})).toBe(
      ['+', ...before, `${name}[redacted]`].join(' '),
    );
    // Known as it is, where it is an argument; inside of a shell's line it is not.
    expect(credentialInText(argv)).toBe(false);
    expect(credentialInText(['sh', '-c', argv.join(' ')])).toBe(true);
  });

  test('the user docker or podman runs as is none, as long as no other word stands before it', () => {
    for (const words of [
      ['docker', 'run', '--rm', '-u', '1000:1000', 'node'],
      ['/usr/bin/podman', 'exec', '-it', '--user', 'node:staff', 'web'],
      ['docker', 'run', '--name=web', '--user=1000:999', 'node'],
    ]) {
      const [inline] = words.filter((word) => word.startsWith('--user='));
      expect(redactedWords(words)).toEqual(
        words.map((word) => (word === inline ? '--user=1000:[redacted]' : word)),
      );
      expect(credentialInText(words)).toBe(false);
      expect(redactedText(`+ ${words.join(' ')}`, {})).toBe(`+ ${words.join(' ')}`);
      expect(credentialInText(['sh', '-c', `cd app && ${words.join(' ')}`])).toBe(false);
    }
    // As far back as is looked, this reads as docker's.
    const far = `curl ${'docker run --name='.padEnd(255, 'a')} -u me:`;
    expect(redactedText(`${far}hunter2`, {})).toBe(`${far}[redacted]`);
    // One way to read a flag's dashes: with two, sixty of them took longer than anybody waits.
    const flags = `docker run${' --a'.repeat(60)} !`;
    expect(redactedText(`${flags} -u me:hunter2`, {})).toBe(`${flags} -u me:[redacted]`);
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
