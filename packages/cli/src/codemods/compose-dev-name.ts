// 32.0.1: the dev compose file names its Compose project (`<app>-dev`). Unnamed, Compose called it
// after the file's directory — `docker` in every app — so two apps' dev stacks on one machine were
// one project and the second `up` took over the first (#1722). Inserted above `services:`; a file
// that already names one is left alone, and one this cannot read is reported with the line to add.

import { YAML } from 'bun';
import { names } from '../templates/naming';
import { devProjectBlock } from '../templates/scaffold-docs';
import type { Codemod, CodemodResult } from './codemod';

export const DEV_COMPOSE_PATH = 'docker/docker-compose.dev.yml';

const NOTHING: CodemodResult = { changed: [], skipped: [] };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The app's kebab name, as the scaffold's dev stack spells it: the `db` service's database. */
const appName = (document: Readonly<Record<string, unknown>>): string | undefined => {
  const services = document['services'];
  const db = isRecord(services) ? services['db'] : undefined;
  const environment = isRecord(db) ? db['environment'] : undefined;
  const database = isRecord(environment) ? environment['POSTGRES_DB'] : undefined;
  return typeof database === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(database)
    ? database
    : undefined;
};

const parse = (source: string): Readonly<Record<string, unknown>> | undefined => {
  try {
    const document: unknown = YAML.parse(source);
    return isRecord(document) ? document : undefined;
  } catch {
    // A file Compose cannot read either: reported below, never rewritten.
    return undefined;
  }
};

const skip = (reason: string): CodemodResult => ({
  changed: [],
  skipped: [{ path: DEV_COMPOSE_PATH, reason, diff: '+name: <app>-dev' }],
});

export const codemod: Codemod = {
  id: 'compose-dev-name',
  since: '32.0.1',
  summary: `${DEV_COMPOSE_PATH} names its Compose project <app>-dev: unnamed, every app's dev stack was the one project \`docker\``,
  async run(app) {
    const source = await app.read(DEV_COMPOSE_PATH);
    if (source === undefined) return NOTHING;
    const document = parse(source);
    if (document !== undefined && document['name'] !== undefined) return NOTHING;
    const name = document === undefined ? undefined : appName(document);
    const services = /^services:[ \t]*\r?$/m.exec(source);
    if (name === undefined || services === null) {
      return skip(
        "it is not the dev stack x new wrote (no top-level services: with a db service's POSTGRES_DB), so no project name was guessed: add a top-level name: this app's own, or Compose calls the project after the directory, docker, and shares it with every other app's",
      );
    }
    const at = services.index;
    await app.write(
      DEV_COMPOSE_PATH,
      `${source.slice(0, at)}${devProjectBlock(names(name))}${source.slice(at)}`,
    );
    return { changed: [DEV_COMPOSE_PATH], skipped: [] };
  },
};
