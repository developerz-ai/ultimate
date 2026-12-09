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

// Keep adjacent quoted fragments in the same word. Only unquoted operators split commands.
const SHELL_TOKEN = /(?:\\.|"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|()"'\\])+|[;&|()\r\n]+/g;
const OPERATORS = /^[;&|()\r\n]+$/;
const SHELL_FRAGMENT = /'([^']*)'|"((?:\\.|[^"\\])*)"|\\([^\r\n])/g;

const decodeWord = (argument: string): string =>
  argument.replace(
    SHELL_FRAGMENT,
    (_raw, single?: string, double?: string, escaped?: string) =>
      single ?? double?.replace(/\\([$\x60"\\\n])/g, '$1') ?? escaped ?? '',
  );

function shellCommands(command: string): readonly (readonly string[])[] {
  const commands: string[][] = [[]];
  for (const [argument] of command.matchAll(SHELL_TOKEN)) {
    if (OPERATORS.test(argument)) commands.push([]);
    else commands.at(-1)?.push(decodeWord(argument));
  }
  return commands;
}

const PROJECT_FLAGS = new Set(['-p', '--project', '-b', '--build']);

export function projectsIn(command: string): readonly string[] {
  const projects = new Set<string>();
  for (const words of shellCommands(command)) {
    const compiler = words.findIndex((word) => /(?:^|\/)tsc$/.test(word));
    if (compiler === -1) continue;
    for (let index = compiler + 1; index < words.length; index++) {
      const word = words[index] ?? '';
      const [flag, inline] = word.split('=', 2);
      if (flag !== undefined && PROJECT_FLAGS.has(flag)) {
        const path = inline ?? words[index + 1];
        if (path !== undefined && !path.startsWith('-')) projects.add(path);
      } else if (!word.startsWith('-') && /\.jsonc?$/.test(word)) {
        projects.add(word);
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
  return shellCommands(command).some((words) => {
    const bun = words.findIndex((word) => /(?:^|\/)bun$/.test(word));
    const test = bun === -1 ? -1 : words.indexOf('test', bun + 1);
    return words.some((argument, index) => {
      if (/(?:^|\/)guards\/?$/.test(argument)) return true;
      if (!/[*?[]/.test(argument)) {
        return (
          test !== -1 &&
          index > test &&
          !argument.startsWith('-') &&
          candidates.some((candidate) => `guards/${candidate}`.includes(argument))
        );
      }
      const leaf = argument.split('/').at(-1) ?? '';
      try {
        return candidates.some((candidate) => new Bun.Glob(leaf).match(candidate));
      } catch {
        return true;
      }
    });
  });
}

export const scriptsReferencingGuard = (
  scripts: readonly GuardScript[],
  name: string,
): readonly string[] =>
  scripts
    .filter(({ command }) => selectsGuard(command, name))
    .map(({ path, name: script }) => `${path} scripts.${script}`);
