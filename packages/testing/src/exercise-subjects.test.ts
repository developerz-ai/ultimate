// The exercise tenant fix against a hostile job name: the repair quotes the name as a parseable
// code literal, so a template marker, script tag or line separator stays inert source text.

import { describe, expect, test } from 'bun:test';
import { renderFixLiteral } from '@ultimat3/core';
import { fixedTenant } from './exercise-subjects';
import { testName } from './test-types';

describe(testName('unit', 'fixedTenant'), () => {
  test('a hostile job name is escaped as a code literal in the tenant repair', () => {
    const parse = new Bun.Transpiler({ loader: 'ts' });
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the name is a hostile literal, not a template.
    const name = 'e`x${1} <script>\u2028\u2029"\\';
    const failed = fixedTenant(name, 'a tenant');
    expect(failed.code).toBe('X_JOB_TENANT_MISMATCH');
    expect(failed.fix.startsWith('tenant: (input) => input.orgId')).toBe(true);
    expect(failed.fix).toContain('then: x exercise <name> --json');
    expect(failed.fix).toContain(`name: ${renderFixLiteral(name, '<job>')}`);
    expect(failed.fix).not.toContain('<script>');
    expect(failed.fix).not.toContain('\u2028');
    expect(failed.fix).not.toContain('\u2029');
    const declaration = /job\(\{ name: ("(?:[^"\\]|\\.)*") \}\)/.exec(failed.fix);
    expect(declaration).not.toBeNull();
    if (declaration === null) return;
    expect(JSON.parse(declaration[1] as string)).toBe(name);
    expect(() =>
      parse.transformSync(`const declaration = ${declaration[1] as string};`),
    ).not.toThrow();
  });
});
