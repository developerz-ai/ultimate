// The structural severity lift: `severity: 'warning'` leaves the exported guard object in any quote
// or position, a gating or absent severity is left alone, and a form it cannot read is reported.

import { describe, expect, test } from 'bun:test';
import { liftSeverity } from './guards-lift-severity';

const guard = (body: string): string =>
  `import type { Guard } from '@ultimat3/cli';\n\nexport const guard: Guard = {\n${body}};\n`;

describe('unit · liftSeverity', () => {
  test('a warning property on its own line goes, whichever quote it is written in', () => {
    for (const quote of ["'", '"', '`']) {
      const before = guard(`  summary: 'x',\n  severity: ${quote}warning${quote},\n  check,\n`);
      expect(liftSeverity(before)).toEqual({
        kind: 'lifted',
        source: guard("  summary: 'x',\n  check,\n"),
      });
    }
  });

  test('a quoted key, one-line objects and a trailing comment', () => {
    expect(liftSeverity(guard(`  "severity": "warning",\n  check,\n`))).toEqual({
      kind: 'lifted',
      source: guard('  check,\n'),
    });
    expect(liftSeverity("export const guard = { check, severity: 'warning' };\n")).toEqual({
      kind: 'lifted',
      source: 'export const guard = { check };\n',
    });
    expect(liftSeverity("export const guard = { severity: 'warning', check };\n")).toEqual({
      kind: 'lifted',
      source: 'export const guard = { check };\n',
    });
    expect(liftSeverity(guard("  severity: 'warning', // mine\n  check,\n"))).toEqual({
      kind: 'lifted',
      source: guard('  // mine\n  check,\n'),
    });
  });

  test('a comment beside the property stays, its comma never read as the separator', () => {
    expect(
      liftSeverity("export const guard = { check, /* local, keep */ severity: 'warning' };\n"),
    ).toEqual({ kind: 'lifted', source: 'export const guard = { check /* local, keep */ };\n' });
    expect(
      liftSeverity("export const guard = { severity: 'warning' /* a, b */, check };\n"),
    ).toEqual({ kind: 'lifted', source: 'export const guard = { /* a, b */ check };\n' });
    expect(liftSeverity(guard("  /* mine, kept */\n  severity: 'warning',\n  check,\n"))).toEqual({
      kind: 'lifted',
      source: guard('  /* mine, kept */\n  check,\n'),
    });
  });

  test('a spread beside a severity is reported, never claimed as lifted', () => {
    expect(liftSeverity(guard("  ...base,\n  severity: 'warning',\n  check,\n"))).toEqual({
      kind: 'unreadable',
      reason: 'its exported `guard` spreads another object',
    });
  });

  test('a computed key could be the severity: reported, never read as gating', () => {
    const computed = {
      kind: 'unreadable' as const,
      reason: 'its exported `guard` has a computed key, which may be its severity',
    };
    expect(liftSeverity(guard("  ['severity']: 'warning',\n  check,\n"))).toEqual(computed);
    expect(liftSeverity(guard("  [KEY]: 'warning',\n  check,\n"))).toEqual(computed);
  });

  test('a comment, a string or a nested object saying it is not the property', () => {
    const source = guard(
      "  // severity: 'warning',\n  summary: \"severity: 'warning'\",\n  meta: { severity: 'warning' },\n  check,\n",
    );
    expect(liftSeverity(source)).toEqual({ kind: 'gates' });
  });

  test('a severity getter is reported for manual removal', () => {
    expect(
      liftSeverity(guard("  get severity() { return 'warning' as const; },\n  check,\n")),
    ).toEqual({
      kind: 'unreadable',
      reason: "its exported `guard`'s severity is an accessor",
    });
  });

  test('an absent severity already gates', () => {
    expect(liftSeverity(guard('  check,\n'))).toEqual({ kind: 'gates' });
    expect(liftSeverity('export const helper = 1;\n')).toEqual({ kind: 'gates' });
  });

  test('a form it cannot read is reported with why', () => {
    expect(liftSeverity(guard('  severity: level,\n  check,\n'))).toEqual({
      kind: 'unreadable',
      reason: "its exported `guard`'s severity is `level`, not a warning literal",
    });
    expect(liftSeverity(guard('  ...base,\n  check,\n'))).toEqual({
      kind: 'unreadable',
      reason: 'its exported `guard` spreads another object',
    });
    expect(liftSeverity("export const guard = make({ severity: 'warning' });\n")).toEqual({
      kind: 'unreadable',
      reason: 'its exported `guard` is not an object literal',
    });
  });
});
