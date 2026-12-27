// The refusal of a serving role that owns something: its lines name roles, and a role may have any name.

import { describe, expect, test } from 'bun:test';
import { driverError } from './errors';
import { SCHEMA_HELD } from './row-security';
import { servingRoleOwns } from './row-security-role';

/** What the migration's block raises for one function of `app`. */
const refusal = (migrator: string) =>
  servingRoleOwns(
    '1_notes',
    driverError('do', {
      severity: 'ERROR',
      code: 'P0001',
      message: `${SCHEMA_HELD} function public.f()`,
      detail: JSON.stringify({
        migrator,
        objects: [{ kind: 'function', name: 'public.f()', owner: 'app' }],
      }),
    }),
  );

describe('servingRoleOwns', () => {
  test('the line gives the object to the migrator whatever that role is called', () => {
    for (const [migrator, spelled] of [
      ['ops-migrator', '"ops-migrator"'],
      ['ops migrator', '"ops migrator"'],
      ['ops "migrator', '"ops ""migrator"'],
      // It would end the line a person pastes.
      ['ops\nmigrator', '<the migrator>'],
    ] as const) {
      expect(refusal(migrator)?.fix).toContain(
        `'alter function public.f() owner to ${spelled}'   what nobody knows: `,
      );
    }
  });
});
