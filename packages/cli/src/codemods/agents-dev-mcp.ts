// 31.22.0: the four `.claude/agents/*.md` the scaffold writes may call the app's dev MCP server
// (`mcp__<app>__*`, the server `.mcp.json` names). Each `tools:` line still as `x new` wrote it
// gains it; one the app changed is the app's choice, left as it is and listed.

import { stringField } from '@ultimat3/core';
import type { Codemod } from './codemod';
import type { SnippetEdit } from './engine-edits';
import { editSnippets, mergeResults, readText } from './engine-edits';

/** Each agent and the `tools:` line `x new` gave it. */
export const AGENT_TOOLS: Readonly<Record<string, string>> = {
  '.claude/agents/shape.md': 'tools: Read, Glob, Grep, Bash',
  '.claude/agents/data.md': 'tools: Read, Write, Edit, Glob, Grep, Bash',
  '.claude/agents/server.md': 'tools: Read, Write, Edit, Glob, Grep, Bash',
  '.claude/agents/web.md': 'tools: Read, Write, Edit, Glob, Grep, Bash',
};

/** The app's name as its root package.json declares it; undefined when it declares none usable. */
export const appName = (manifest: string): string | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    return undefined;
  }
  const name = stringField(parsed, 'name');
  return name !== undefined && /^[a-z0-9][a-z0-9-]*$/.test(name) ? name : undefined;
};

/** An agent held to a list of tools with none of the server's on it: no list is every tool. */
const lacksServer = (text: string, server: string): boolean =>
  /^tools:/m.test(text) && !text.includes(server);

export const codemod: Codemod = {
  id: 'agents-dev-mcp',
  since: '31.22.0',
  summary:
    ".claude/agents/*.md may call the app's dev MCP server: mcp__<app>__* on each tools: line",
  async run(app) {
    const name = appName((await readText(app, 'package.json'))?.text ?? '');
    if (name === undefined) {
      const held: string[] = [];
      for (const path of Object.keys(AGENT_TOOLS)) {
        if (lacksServer((await app.read(path)) ?? '', 'mcp__')) held.push(path);
      }
      if (held.length === 0) return { changed: [], skipped: [] };
      const reason = `it declares no name of lowercase letters, digits and hyphens, and the dev MCP server is called after it: add mcp__<app>__*, the server .mcp.json names, to the tools: line of ${held.join(', ')}`;
      return { changed: [], skipped: [{ path: 'package.json', reason }] };
    }
    const results = [];
    for (const [path, tools] of Object.entries(AGENT_TOOLS)) {
      // The front matter's own line, newline-bounded, so a longer `tools:` line never matches.
      const edit: SnippetEdit = {
        from: `\n${tools}\n`,
        to: `\n${tools}, mcp__${name}__*\n`,
        optional: true,
        owes: (text) => lacksServer(text, `mcp__${name}__`),
      };
      results.push(await editSnippets(app, path, [edit]));
    }
    return mergeResults(results);
  },
};
