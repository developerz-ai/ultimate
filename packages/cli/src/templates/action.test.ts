// The one fact `x g action` reads from the app's disk: whether the slice's `errors.ts` declares the
// `<Feature>NotFoundError` the handler would throw. Measured in one adopter's `fleet` slice, whose
// `errors.ts` declares `HostNotFoundError` and `SessionNotFoundError` and no `FleetNotFoundError`:
// the generated action failed at import, and because `x db gen` and `x manifest` load every
// module, one generated-and-not-yet-edited file made both refuse to run.

import { describe, expect, test } from 'bun:test';
// why: Bun has no API for a temporary directory or a symlink, and loading a generated file for
// real needs both — a sandbox on disk that borrows the workspace's installed packages.
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os'; // why: same — no Bun native answers the platform temp root.
import { join } from 'node:path'; // why: same — the sandbox's paths are joined, never concatenated.
import { HANDWRITTEN_ERRORS, INVOICE_ENTITY } from '../scaffold-fixture';
import { sandboxPath, workspaceRoot } from '../scaffold-typecheck-fixture';
import { actionFiles } from './action';
import { sliceExports } from './slice-foundation';

/** A slice with data: the lookup-by-id shape is only for a feature that has an entity to read. */
const target = {
  surfaceDir: 'apps/web/app',
  feature: 'fleet',
  sliceEntity: "export const fleet = entity('fleets', { tenant: 'orgId', columns: {} });\n",
} as const;

/** One adopter's `fleet/errors.ts`, cut to the shape that matters: two classes, neither ours. */
const FLEET_ERRORS = `import { UltimateError } from '@ultimat3/core';

// TODO: a FleetNotFoundError would go here — a comment, and not an export.
export class HostNotFoundError extends UltimateError {
  constructor(input: { id: string }) {
    super({ code: 'X_HOST_NOT_FOUND', cause: \`no host \${input.id}\`, fix: 'x queries list' });
  }
}
export class SessionNotFoundError extends UltimateError {
  constructor(input: { id: string }) {
    super({ code: 'X_SESSION_NOT_FOUND', cause: \`no session \${input.id}\`, fix: 'x queries list' });
  }
}
`;

const sourceOf = (files: ReturnType<typeof actionFiles>, suffix: string): string => {
  const file = files.find((each) => each.path.endsWith(suffix));
  if (file === undefined || typeof file.contents !== 'string')
    return expect.unreachable(`no ${suffix} was emitted`);
  return file.contents;
};

describe('unit · sliceExports reads what a slice module exports', () => {
  test('a declared class, const or function counts; a comment or a type does not', () => {
    expect(sliceExports(FLEET_ERRORS, 'HostNotFoundError')).toBe(true);
    expect(sliceExports(FLEET_ERRORS, 'SessionNotFoundError')).toBe(true);
    expect(sliceExports(FLEET_ERRORS, 'FleetNotFoundError')).toBe(false);
    expect(sliceExports('export const FleetNotFoundError = 1;', 'FleetNotFoundError')).toBe(true);
    expect(sliceExports('export function FleetNotFoundError() {}', 'FleetNotFoundError')).toBe(
      true,
    );
    expect(sliceExports('export type FleetNotFoundError = never;', 'FleetNotFoundError')).toBe(
      false,
    );
    expect(sliceExports('class FleetNotFoundError {}', 'FleetNotFoundError')).toBe(false);
  });

  test('an export list counts, under the name it exports AS', () => {
    const listed = 'class Missing {}\nexport { Missing as FleetNotFoundError, other };';
    expect(sliceExports(listed, 'FleetNotFoundError')).toBe(true);
    expect(sliceExports(listed, 'Missing')).toBe(false);
    expect(sliceExports(listed, 'other')).toBe(true);
  });
});

describe('unit · x g action into a feature with no entity writes no entity', () => {
  test('the neutral body: no lookup, no errors.ts, no entity.ts, only the policy it evaluates', () => {
    const files = actionFiles('ping-fleet', { surfaceDir: 'apps/web/app', feature: 'fleet' });
    const paths = files.map((file) => file.path);
    expect(paths).toContain('apps/web/app/fleet/policy.ts');
    expect(paths).not.toContain('apps/web/app/fleet/entity.ts');
    expect(paths).not.toContain('apps/web/app/fleet/errors.ts');
    const source = sourceOf(files, 'actions/ping-fleet.ts');
    expect(source).not.toContain('../repo');
    expect(source).not.toContain('../errors');
  });
});

// It answered the row it had read, or its own input: every generated test passed, and an action
// that did nothing answered 200.
describe('unit · a body nobody wrote refuses, naming the file to write it in', () => {
  const shapes = {
    'no entity': { surfaceDir: 'apps/web/app', feature: 'fleet' },
    'a row to look up': target,
    'an errors.ts with no lookup error': { ...target, sliceErrors: FLEET_ERRORS },
  } as const;
  for (const [shape, options] of Object.entries(shapes)) {
    test.each([
      ['action', false],
      ['mutator', true],
    ] as const)(`${shape}: x g %s`, (_kind, mutator) => {
      const files = actionFiles('ping-fleet', { ...options, mutator });
      const source = sourceOf(files, 'actions/ping-fleet.ts');
      expect(source).toContain("import { NotImplementedError } from '@ultimat3/core';");
      expect(source).toContain('throw new NotImplementedError({');
      expect(source).toContain(
        'edit apps/web/app/fleet/actions/ping-fleet.ts — replace this throw',
      );
      // Nothing is answered, so nothing reads as done.
      expect(source).not.toMatch(/^ +return /m);
      const entry = files.flatMap((file) => ('exercise' in file ? [file.exercise] : []))[0];
      expect(entry?.value).toStartWith("{\n  off: 'no body yet: delete this line");
      // The actor it would run as stays beside it: one deleted line turns the exercise on.
      expect(entry?.value).toContain("permissions: ['fleet:write'],");
    });
  }
});

describe('unit · x g action throws the feature error only where the slice declares it', () => {
  test('a slice with no errors.ts yet gets one, and the action throws from it', () => {
    const files = actionFiles('ping-fleet', target);
    const source = sourceOf(files, 'actions/ping-fleet.ts');
    expect(source).toContain("import { FleetNotFoundError } from '../errors';");
    expect(source).toContain('throw new FleetNotFoundError({ id: input.id })');
    expect(sliceExports(sourceOf(files, 'fleet/errors.ts'), 'FleetNotFoundError')).toBe(true);
  });

  test("a slice whose errors.ts declares the class keeps the lookup — the file is the author's", () => {
    const declared = `${FLEET_ERRORS}export class FleetNotFoundError extends HostNotFoundError {}\n`;
    const source = sourceOf(
      actionFiles('ping-fleet', { ...target, sliceErrors: declared }),
      'actions/ping-fleet.ts',
    );
    expect(source).toContain("from '../errors'");
    expect(source).toContain('repo.byId(input.id)');
  });

  for (const [kind, mutator] of [
    ['action', false],
    ['mutator', true],
  ] as const) {
    test(`a slice whose errors.ts lacks the class gets a ${kind} that names no such import`, () => {
      const source = sourceOf(
        actionFiles('ping-fleet', { ...target, mutator, sliceErrors: FLEET_ERRORS }),
        'actions/ping-fleet.ts',
      );
      expect(source).not.toContain("'../errors'");
      expect(source).not.toContain("'../repo'");
      expect(source).not.toContain('throw new Fleet');
      // The comment says what the slice is missing, by the name the author would declare.
      expect(source).toContain('declares no FleetNotFoundError');
      expect(source).toContain(`= ${kind}({`);
    });
  }

  test('a generated mutator declares idempotent: true — the framework refuses one without it', () => {
    const emitted = (mutator: boolean): string =>
      sourceOf(
        actionFiles('ping-fleet', { ...target, mutator, sliceErrors: FLEET_ERRORS }),
        'actions/ping-fleet.ts',
      );
    // A template is a string no typecheck reads: `X_MUTATOR_NOT_IDEMPOTENT` at the first import of
    // a freshly generated file is what this pins against.
    expect(emitted(true)).toMatch(/^ {2}idempotent: true,$/m);
    // An action is not replayed by construction, so the generator decides nothing for it.
    expect(emitted(false)).not.toContain('idempotent');
  });

  test('the generated action loads — the whole defect was a file that did not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-action-'));
    try {
      // The sandbox borrows THIS package's installed dependencies — the `@ultimat3/*` links live
      // per workspace, not at the root, and the typecheck gate maps them through `paths`, which
      // a runtime `import()` never reads. The action imports `@ultimat3/action`; its slice's
      // `../policy` imports two more.
      symlinkSync(
        join(workspaceRoot(), 'packages', 'cli', 'node_modules'),
        join(dir, 'node_modules'),
        'dir',
      );
      for (const file of actionFiles('ping-fleet', { ...target, sliceErrors: FLEET_ERRORS })) {
        await Bun.write(sandboxPath(dir, file.path), file.contents);
      }
      // The app's own errors.ts, as `x g` would have found it — the foundation's is `if-absent`.
      await Bun.write(sandboxPath(dir, 'apps/web/app/fleet/errors.ts'), FLEET_ERRORS);

      const loaded = (await import(
        sandboxPath(dir, 'apps/web/app/fleet/actions/ping-fleet.ts')
      )) as {
        readonly pingFleet: { readonly kind: string };
      };

      expect(loaded.pingFleet.kind).toBe('action');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the typecheck battery compiles both shapes, so tsc has the second one too', () => {
    // Pinned here rather than trusted: the contract gate compiles whatever the fixture lists, and
    // a fixture that lists only the slice `x g resource` wrote compiles only the shape that never
    // failed.
    expect(sliceExports(HANDWRITTEN_ERRORS, 'InvoiceNotFoundError')).toBe(false);
  });
});

const FOUND = 'its row is read once, and the work nobody wrote is refused';

describe('unit · the unit test x g action writes runs the handler, in the shape the slice earns', () => {
  const unitOf = (name: string, options: Parameters<typeof actionFiles>[1]): string => {
    const file = actionFiles(name, options).find((one) => one.path.endsWith(`/${name}.test.ts`));
    if (file === undefined || typeof file.contents !== 'string') {
      return expect.unreachable(`x g action ${name} writes no unit test`);
    }
    return file.contents;
  };
  const invoice = { surfaceDir: 'apps/web/app', feature: 'invoice', dbModule: '@acme/db' } as const;

  test('no entity: the grant refusal first, then the unwritten work’s — and no store', () => {
    const unit = unitOf('ping', { surfaceDir: 'apps/web/app', feature: 'ping' });
    expect(unit).toContain("toBeUltimateError('X_FORBIDDEN')");
    expect(unit).toContain('an actor without the grant');
    expect(unit).toContain("expect(refused).toBeUltimateError('X_NOT_IMPLEMENTED');");
    expect(unit.indexOf('an actor without the grant')).toBeLessThan(
      unit.indexOf('the handler refuses a writer in the org until its work is written'),
    );
    expect(unit).not.toContain('driver');
    expect(unit).not.toContain('repo');
  });

  test('the scaffold entity: the missing row first, then the row it found and did nothing to', () => {
    const unit = unitOf('send-invoice', { ...invoice, sliceEntity: INVOICE_ENTITY });
    expect(unit).toContain("toBeUltimateError('X_INVOICE_NOT_FOUND')");
    expect(unit).toContain(FOUND);
    expect(unit).toContain('the handler refuses an id nothing holds');
    expect(unit.indexOf('the handler refuses an id nothing holds')).toBeLessThan(
      unit.indexOf(FOUND),
    );
    expect(unit).toContain('repo.insert(draft)');
    expect(unit).toContain("import { driver } from '@acme/db';");
    expect(unit).toContain('driver.reset?.();');
  });

  test('an entity an author reshaped: the missing row only, and nothing is stored', () => {
    const reshaped = INVOICE_ENTITY.replace('title: text(', 'subject: text(');
    const unit = unitOf('send-invoice', { ...invoice, sliceEntity: reshaped });
    expect(unit).toContain("toBeUltimateError('X_INVOICE_NOT_FOUND')");
    expect(unit).not.toContain('repo.insert');
    expect(unit).not.toContain('driver');
  });

  test('a slice whose errors.ts declares no NotFound has no lookup to test: the neutral cases', () => {
    const unit = unitOf('ping-invoice', {
      ...invoice,
      sliceEntity: INVOICE_ENTITY,
      sliceErrors: HANDWRITTEN_ERRORS,
    });
    expect(unit).not.toContain('NOT_FOUND');
    expect(unit).toContain("expect(refused).toBeUltimateError('X_NOT_IMPLEMENTED');");
  });

  test('a mutator runs its local twin against the client store, twice, and its server half', () => {
    const unit = unitOf('rename-invoice', { ...invoice, mutator: true });
    expect(unit).toContain("const TABLE = 'invoices';");
    expect(unit).toContain('const store = memoryLocalTx({ [TABLE]: {');
    // Twice: a rebase replays the queued write, and a twin that climbs per replay is the defect.
    expect(unit.match(/target\.local\(store\.tx, input\);/g)).toHaveLength(3);
    expect(unit).toContain('the local twin invents no row the store never held');
    expect(unit).toContain("expect(refused).toBeUltimateError('X_NOT_IMPLEMENTED');");
    // An action carries no client half, so its test imports no client store.
    expect(unitOf('ping', { surfaceDir: 'apps/web/app', feature: 'ping' })).not.toContain(
      'memoryLocalTx',
    );
  });
});
