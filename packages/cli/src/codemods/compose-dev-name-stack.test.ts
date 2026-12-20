// oldDevStack against the real docker, when this machine has one answering: a volume labelled as
// a compose project's is found under that project, with its compose key, and nothing else is.
// A project of the test's own, never `docker`: an unnamed dev stack of the user's may be there —
// named by a fresh UUID, and removed only once this test has created it.

import { afterAll, describe, expect, test } from 'bun:test';
import { exec } from '../exec';
import { oldDevStack } from './compose-dev-name-stack';

const hasDocker = async (): Promise<boolean> => {
  if (Bun.which('docker') === null) return false;
  return (await exec(['docker', 'info', '--format', '{{.ID}}'], { cwd: import.meta.dir })).ok;
};

// Skipped, and why: no docker binary on PATH, or its daemon does not answer `docker info`.
const ready = await hasDocker();
const project = `xtest-cdn-${crypto.randomUUID()}`;
const volume = `${project}_s3bucket`;
let created = false;

afterAll(async () => {
  if (created) await exec(['docker', 'volume', 'rm', volume], { cwd: import.meta.dir });
});

describe('unit · compose-dev-name, what the real docker holds under a project', () => {
  test.skipIf(!ready)('a labelled volume is held, with its key; no container is', async () => {
    expect(await oldDevStack(exec, import.meta.dir, project)).toEqual({ kind: 'empty' });
    const made = await exec(
      [
        'docker',
        'volume',
        'create',
        '--label',
        `com.docker.compose.project=${project}`,
        '--label',
        'com.docker.compose.volume=s3bucket',
        volume,
      ],
      { cwd: import.meta.dir },
    );
    created = made.ok;
    expect(made.ok).toBe(true);
    expect(await oldDevStack(exec, import.meta.dir, project)).toEqual({
      kind: 'held',
      volumes: [{ name: volume, key: 's3bucket' }],
      containers: [],
      owner: { kind: 'unknown' },
    });
  });
});
