// One session for each database probe of `x doctor`, held for every file of it.

import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { doctorClient } from './doctor-client';

describe('unit · the client a probe asks with', () => {
  test('is one session, for the role with the largest pool too, and says whose it is', async () => {
    const client = doctorClient('postgres://nobody@127.0.0.1:1/none', {}, 'web');
    expect(client.profile.max).toBe(1);
    await client.close();
  });

  // By the factory's name alone, so an import of it under another one is found too.
  test('no probe opens a pool of its own', async () => {
    const own: string[] = [];
    for await (const file of new Glob('doctor*.ts').scan({ cwd: import.meta.dir })) {
      if (/\.test\.ts$|-fixture\.ts$/.test(file) || file === 'doctor-client.ts') continue;
      if ((await Bun.file(`${import.meta.dir}/${file}`).text()).includes('postgresClient')) {
        own.push(file);
      }
    }
    expect(own).toEqual([]);
  });
});
