// Package scripts may select a nonstandard TS project or a vendored guard without importing it.

import { isJsonObject } from '@ultimat3/core';
import type { CodemodApp } from './codemod';

export interface GuardScript {
  readonly path: string;
  readonly name: string;
  readonly command: string;
}

interface ScriptScan {
  readonly scripts: readonly GuardScript[];
  readonly unreadable: readonly string[];
}

/** Package scripts can name both the compiler project and the guard without a JS import. */
export async function guardScripts(app: CodemodApp): Promise<ScriptScan> {
  const scripts: GuardScript[] = [];
  const unreadable: string[] = [];
  for (const path of await app.glob('**/package.json')) {
    if (path.split('/').includes('node_modules')) continue;
    try {
      const text = await app.read(path);
      const manifest: unknown = text === undefined ? null : Bun.JSONC.parse(text);
      if (!isJsonObject(manifest)) {
        unreadable.push(path);
        continue;
      }
      const commands = manifest['scripts'];
      if (!isJsonObject(commands)) continue;
      for (const [name, command] of Object.entries(commands)) {
        if (typeof command === 'string') scripts.push({ path, name, command });
      }
    } catch {
      unreadable.push(path);
    }
  }
  return { scripts, unreadable };
}

const TSC_CALL = /(?:^|[;&|\s])(?:[^\s;&|]*\/)?tsc(?=\s)([^;&|\r\n]*)/g;
const PROJECT_FLAG =
  /(?:^|\s)(?:-p|--project|-b|--build)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g;
const CONFIG_ARGUMENT = /(?:"([^"]+\.jsonc?)"|'([^']+\.jsonc?)'|([^\s"';&|]+\.jsonc?))(?=\s|$)/g;

export function projectsIn(command: string): readonly string[] {
  const projects = new Set<string>();
  for (const call of command.matchAll(TSC_CALL)) {
    for (const pattern of [PROJECT_FLAG, CONFIG_ARGUMENT]) {
      for (const match of (call[1] ?? '').matchAll(pattern)) {
        const file = match[1] ?? match[2] ?? match[3];
        if (file !== undefined && !file.startsWith('-')) projects.add(file);
      }
    }
  }
  return [...projects];
}

// A project path in a command is relative to its package only while the shell stays there.
export const changesDirectory = (command: string): boolean =>
  /(?:^|[;&|()\s])(?:cd|pushd|popd)\s|(?:^|\s)--(?:cwd|prefix)(?:[=\s]|$)/.test(command);

function selectsGuard(command: string, name: string): boolean {
  if (command.includes(name)) return true;
  const candidates = [`${name}.ts`, `${name}.tsx`, `${name}.test.ts`, `${name}.test.tsx`];
  return command.split(/\s+/).some((word) => {
    const token = word.replace(/^["']+|["');]+$/g, '');
    if (/(?:^|\/)guards\/?$/.test(token)) return true;
    if (!/[*?[]/.test(token)) return false;
    const leaf = token.split('/').at(-1) ?? '';
    try {
      return candidates.some((candidate) => new Bun.Glob(leaf).match(candidate));
    } catch {
      return true;
    }
  });
}

export const scriptsReferencingGuard = (
  scripts: readonly GuardScript[],
  name: string,
): readonly string[] =>
  scripts
    .filter(({ command }) => selectsGuard(command, name))
    .map(({ path, name: script }) => `${path} scripts.${script}`);
