// Single responsibility: the services a run's test files declare, read from their `needs: [...]`
// literals. Never a guess: a declaration that is not a literal list of known services, or a file
// that declares nothing (its options may come from another module), makes the answer undefined.

// why: Bun ships no path-resolve primitive; a run's file paths are relative to its root.
import { resolve } from 'node:path';
import type { TestService } from '@ultimat3/testing';
import { TEST_SERVICE_ENV } from '@ultimat3/testing';

const NEEDS = /(?<![\w$])needs\s*:\s*/g;
const ITEM = /^(['"])([a-z]+)\1$/;

const isService = (name: string): name is TestService => Object.hasOwn(TEST_SERVICE_ENV, name);

/** One file's declared services, or undefined when one of its `needs:` cannot be read. */
function fileNeeds(source: string): readonly TestService[] | undefined {
  const found: TestService[] = [];
  let declared = false;
  for (const match of source.matchAll(NEEDS)) {
    declared = true;
    const open = match.index + match[0].length;
    if (source[open] !== '[') return undefined;
    const close = source.indexOf(']', open);
    // Unterminated: no list to read.
    if (close === -1) return undefined;
    const items = source
      .slice(open + 1, close)
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '');
    for (const item of items) {
      const name = ITEM.exec(item)?.[2];
      if (name === undefined || !isService(name)) return undefined;
      found.push(name);
    }
  }
  return declared ? found : undefined;
}

/** Every service the files declare, once each in first-seen order; undefined if any is unread. */
export function declaredNeeds(sources: readonly string[]): readonly TestService[] | undefined {
  if (sources.length === 0) return undefined;
  const all = new Set<TestService>();
  for (const source of sources) {
    const needs = fileNeeds(source);
    if (needs === undefined) return undefined;
    for (const service of needs) all.add(service);
  }
  return [...all];
}

/** The run's files read from `root` and their declarations; a file that cannot be read is no answer. */
export async function skippedNeeds(
  root: string,
  paths: readonly string[],
): Promise<readonly TestService[] | undefined> {
  const sources: string[] = [];
  for (const path of paths) {
    const file = Bun.file(resolve(root, path));
    if (!(await file.exists())) return undefined;
    sources.push(await file.text());
  }
  return declaredNeeds(sources);
}
