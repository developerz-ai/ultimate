// 32.0.1: the dev compose file names its Compose project (`<app>-dev`), the root package.json's
// `name`, above `services:` — unnamed, every app's stack was project `docker` and a second `up` took
// over the first (#1722). A valid name stays; what it cannot place is reported; data docker still
// holds under the old project is refused (asked through the Runner).

import type { Runner } from '../exec';
import { exec } from '../exec';
import { names } from '../templates/naming';
import { devProjectBlock, devProjectName } from '../templates/scaffold-docs';
import { appName } from './agents-dev-mcp';
import type { Codemod, CodemodResult } from './codemod';
import { orphanedSkip, unknownSkip } from './compose-dev-name-refusal';
import { DEV_COMPOSE_PATH, oldDevStack } from './compose-dev-name-stack';
import { yamlMapping } from './yaml-mapping';

export { DEV_COMPOSE_PATH };

/** Compose's own rule for a project name: lowercase letters, digits, `-` and `_`. */
export const COMPOSE_PROJECT_NAME = /^[a-z0-9][a-z0-9_-]*$/;

const NOTHING: CodemodResult = { changed: [], skipped: [] };

/** The top-level `services:` key on its own line, a trailing comment allowed. */
const SERVICES_LINE = /^services:[ \t]*(#.*)?\r?$/m;

const skip = (reason: string, name = '<app>'): CodemodResult => ({
  changed: [],
  skipped: [{ path: DEV_COMPOSE_PATH, reason, diff: `+name: ${name}-dev` }],
});

/** The codemod over `runner`, the one seam docker is asked through; `codemod` is it over `exec`. */
export const composeDevName = (runner: Runner): Codemod => ({
  id: 'compose-dev-name',
  since: '32.0.1',
  summary: `${DEV_COMPOSE_PATH} names its Compose project <app>-dev: unnamed, every app's dev stack was the one project \`docker\``,
  async run(app) {
    const source = await app.read(DEV_COMPOSE_PATH);
    if (source === undefined) return NOTHING;
    const document = yamlMapping(source);
    if (document === undefined) {
      return skip('it does not parse as a YAML mapping, so nothing was inserted into it');
    }
    const declared = document['name'];
    if (typeof declared === 'string' && COMPOSE_PROJECT_NAME.test(declared)) return NOTHING;
    if (declared !== undefined) {
      return skip(
        `its name: ${JSON.stringify(declared)} is not a Compose project name (lowercase letters, digits, - and _, starting with a letter or digit): replace it with this app's own`,
      );
    }
    const name = appName((await app.read('package.json')) ?? '');
    if (name === undefined) {
      return skip(
        "package.json declares no usable name (lowercase letters, digits and -), so no project name was guessed: add a top-level name: this app's own, or Compose calls the project after the directory, docker, and shares it with every other app's",
      );
    }
    const services = SERVICES_LINE.exec(source);
    if (services === null) {
      return skip(
        'it has no top-level services: line to insert the name above (a flow-style or quoted key), so it was left alone: add the line by hand',
        name,
      );
    }
    // Last, after every reason to leave the file alone: an app already named never asks docker.
    const project = devProjectName(names(name));
    const stack = await oldDevStack(runner, app.root);
    if (stack.kind === 'held') return { changed: [], skipped: [orphanedSkip(stack, project)] };
    if (stack.kind === 'unknown') {
      return { changed: [], skipped: [unknownSkip(stack.detail, project)] };
    }
    const at = services.index;
    await app.write(
      DEV_COMPOSE_PATH,
      `${source.slice(0, at)}${devProjectBlock(names(name))}${source.slice(at)}`,
    );
    return { changed: [DEV_COMPOSE_PATH], skipped: [] };
  },
});

export const codemod: Codemod = composeDevName(exec);
