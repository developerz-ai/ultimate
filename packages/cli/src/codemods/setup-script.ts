// The script `bun run setup` runs in an app whose setup is not `bin/setup.ts`: a bash `bin/setup`,
// read by the codemods that name a step to add to it. None is ever edited.

import { isJsonObject, stringField } from '@ultimat3/core';
import type { CodemodApp } from './codemod';

/** `scripts.setup` from the app's package.json, when it declares one. */
const setupCommand = (manifest: string | undefined): string | undefined => {
  if (manifest === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    return undefined;
  }
  const scripts = isJsonObject(parsed) ? parsed['scripts'] : undefined;
  return isJsonObject(scripts) ? stringField(scripts, 'setup') : undefined;
};

/** The first word of that command that names a file the app holds: past `bash`, before its flags. */
export async function setupScript(
  app: CodemodApp,
): Promise<{ readonly path: string; readonly text: string } | undefined> {
  const command = setupCommand(await app.read('package.json'));
  for (const token of command?.split(/\s+/) ?? []) {
    const path = token.replace(/^\.\//, '');
    const text = path === '' ? undefined : await app.read(path);
    if (text !== undefined) return { path, text };
  }
  return undefined;
}
