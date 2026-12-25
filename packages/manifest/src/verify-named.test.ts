// `X_MANIFEST_BREAKING` names everything that broke. Its cause listed three changes and a count,
// which was three operations while a change named one; since each change names a member, it was
// three members, often of one action, and no command printed the others.

import { describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import { fixtureAction, fixtureManifest } from './diff-fixture';
import type { ActionFact, Manifest } from './schema';
import { verifyContract } from './verify';

const LETTERS = ['a', 'b', 'c', 'd'];
const answering = (name: string, members: readonly string[]): ActionFact => ({
  ...fixtureAction(name, 'post:publish'),
  output: {
    type: 'object',
    properties: Object.fromEntries(members.map((member) => [member, { type: 'string' }])),
  },
});
const refusal = (before: Manifest, after: Manifest): UltimateError => {
  try {
    verifyContract({ before, after });
  } catch (error) {
    if (error instanceof UltimateError) return error;
  }
  return expect.unreachable('the contract is broken');
};
const losing = (names: readonly string[]): UltimateError =>
  refusal(
    fixtureManifest({ actions: names.map((name) => answering(name, LETTERS)) }),
    fixtureManifest({ actions: names.map((name) => answering(name, [])) }),
  );

describe('unit · the cause of a broken contract', () => {
  test('each action once, with how many more of it there are', () => {
    const { cause } = losing(['approve', 'invite', 'remove']);
    expect(cause).toStartWith('12 breaking change(s) ');
    expect(cause).toEndWith(
      ': actions.approve.output.a: member removed (+3 more); ' +
        'actions.invite.output.a: member removed (+3 more); ' +
        'actions.remove.output.a: member removed (+3 more)',
    );
  });

  test('past ten, the rest by name and count: none is left out', () => {
    const names = Array.from({ length: 14 }, (_, at) => `send${String(at).padStart(2, '0')}`);
    const { cause } = losing(names);
    for (const name of names) expect(cause).toContain(`actions.${name}`);
    expect(cause).toEndWith(
      '; and actions.send10 (4), actions.send11 (4), actions.send12 (4), actions.send13 (4)',
    );
  });

  test('a name with dots in it is one name', () => {
    const job = (name: string, input: string) => ({
      name,
      input: { type: 'object', properties: { to: { type: input } } },
      queue: 'default',
      retry: { attempts: 3, backoff: 'exponential' },
      steps: [],
    });
    const { cause } = refusal(
      fixtureManifest({ jobs: [job('mail', 'string'), job('mail.send', 'string')] }),
      fixtureManifest({ jobs: [job('mail', 'number'), job('mail.send', 'number')] }),
    );
    expect(cause).toContain('jobs.mail.input.to: ');
    expect(cause).toContain('jobs.mail.send.input.to: ');
    expect(cause).not.toContain('more');
  });

  // Merge base without `records`, an output with an entity row and one member more. A major is no
  // repair for a file that is too old: the base has to say what it did not.
  test('a base too old to say what an answer was: its fix is that file, not a major', () => {
    const base = (records?: boolean): ActionFact => ({
      ...answering('send', ['a']),
      ...(records === undefined ? {} : { records }),
    });
    const more = { ...answering('send', ['a', 'b']), records: true };
    const error = refusal(
      fixtureManifest({ actions: [base()] }),
      fixtureManifest({ actions: [more] }),
    );
    expect(error.fix).toStartWith('x manifest   # on the base branch, without this change');
    expect(error.fix).toContain('merge that x.manifest.json first');
    expect(error.cause).toContain('too old to say');
    // One real break beside it, and the major is the way out again.
    const gone = refusal(
      fixtureManifest({ actions: [base(), answering('gone', ['a'])] }),
      fixtureManifest({ actions: [more] }),
    );
    expect(gone.fix).toStartWith('bun pm pkg set version=');
  });
});
