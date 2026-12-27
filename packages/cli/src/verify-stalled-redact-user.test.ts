// The password behind the name that `-u` gives, in a command and in what one printed: curl's in each
// form it is written in, and not the user that docker runs as.

import { expect, test } from 'bun:test';
import {
  credentialInText,
  redactedArgv,
  redactedText,
  redactedWords,
} from './verify-stalled-redact';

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
  // Each letter that curl takes with no value, in front of either.
  [['curl'], '-012346#aBfgGhiIjJklLMnNOpqRsSvVZume:', 'hunter2'],
  [['curl', '-4#squ'], 'me:', 'hunter2'],
  // A name with a flag in it is read to its own end.
  [['curl', '-u'], 'me@-x.test:', 'hunter2'],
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

test('a name may be of any length, in quotes or not', () => {
  const word = 'n'.repeat(5_000);
  expect(redactedText(`curl -u ${word}:hunter2 x\nok`, {})).toBe(`curl -u ${word}:[redacted]\nok`);
  const name = 'my name '.repeat(1_000);
  expect(redactedText(`curl -u "${name}:hunter2" x\nok`, {})).toBe(
    `curl -u "${name}:[redacted]\nok`,
  );
});

// Each flag's name was read from its own start: 100,000 characters of `@-u` would be 1.7 billion steps.
test.each([
  '-u ',
  '-u',
  '-u a:',
  '@-u',
  '@-qu',
  '-u "',
  '-u "a ',
  '-u @',
  '-u\\',
  '#-u=',
  'docker -u a:b\n',
  'docker run -u a:b;',
])('a megabyte of %p is read as fast as any other', (piece) => {
  const text = piece.repeat(1_000_000 / piece.length);
  expect(redactedText(text, {})).not.toBe('');
  expect(redactedText(`-u ${text}`, {})).not.toBe('');
  expect(redactedText(`-u "${text}`, {})).not.toBe('');
});

test('a command with a thousand flags is looked at once', () => {
  const pairs = Array.from({ length: 20_000 }, (_, at) => ['-u', `me:hunter-${at}`]).flat();
  const shown = redactedWords(['docker', 'run', ...pairs]);
  // The first is docker's own, whom to run as, and none behind it.
  expect(shown.filter((word) => word.includes('hunter'))).toEqual(['me:hunter-0']);
  expect(shown[3]).toBe('me:hunter-0');
});
