// The duplicate catalog refusal is built from a runtime name, so its code-shaped `fix:` must keep
// that value data-only: '<' and U+2028/U+2029 cannot survive into executable syntax.

import { describe, expect, test } from 'bun:test';
import { McpCatalogToolDuplicateError } from './catalog-errors';

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const HOSTILE = `</script><img src=x>${LS}${PS}"\\`;

describe('McpCatalogToolDuplicateError code-shaped fix', () => {
  test('a normal runtime name keeps the exact supported fix wording', () => {
    const error = new McpCatalogToolDuplicateError({
      name: 'acme_crm',
      kind: 'tool',
      first: 'tools:',
    });
    expect(error.code).toBe('X_MCP_CATALOG_TOOL_DUPLICATE');
    expect(error.fix).toBe(
      'defineAppMcp({ catalog: (caller) => ({ tools: [runtimeTool({ name: \'<unique-name>\', … })] }) }) — rename the runtime tool now called "acme_crm"; x mcp tools --json lists the static names',
    );
  });

  test('hostile name characters cannot alter the generated fix syntax', () => {
    const error = new McpCatalogToolDuplicateError({
      name: HOSTILE,
      kind: 'tool',
      first: 'tools:',
    });
    expect(error.code).toBe('X_MCP_CATALOG_TOOL_DUPLICATE');
    expect(error.fix).not.toContain('</script>');
    expect(error.fix).not.toContain('<img');
    expect(error.fix).not.toContain(LS);
    expect(error.fix).not.toContain(PS);
    // The value stays readable as data, with syntax-significant characters escaped.
    expect(error.fix).toContain('\\u003c/script>');
    expect(error.fix).toContain('\\u2028');
    expect(error.fix).toContain('\\u2029');
    const renderedName = error.fix.split('now called ')[1]?.split('; x mcp tools')[0] ?? '';
    expect(renderedName).toBe('"\\u003c/script>\\u003cimg src=x>\\u2028\\u2029\\"\\\\"');
    expect(JSON.parse(renderedName)).toBe(HOSTILE);
    // Authored prose markers are untouched, and the fix stays one instruction line.
    expect(error.fix).toContain("name: '<unique-name>'");
    expect(error.fix).toContain('now called "');
    expect(error.fix.split('\n')).toHaveLength(1);
  });

  test('a non-string name falls back to the authored placeholder', () => {
    const error = new McpCatalogToolDuplicateError({
      name: { toString: () => '</script>' },
      kind: 'resource',
      first: 'groups:',
    });
    expect(error.fix).toContain('now called <its name>');
    expect(error.fix).not.toContain('</script>');
  });
});
