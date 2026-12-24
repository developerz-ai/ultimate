// Metadata s3 refuses, on the disks that keep it: kept, as it always was, and said out loud. A green
// suite on the memory disk was the first anyone heard of `X_INVARIANT`, and a local disk in
// production said nothing at all.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { installLogSink, stringField } from '@ultimat3/core';
import type { StorageDriver } from './driver';
import { localDriver } from './driver-local';
import { memoryStorageDriver } from './driver-memory';
import { objectHeaders } from './driver-s3-lock';
import { resetMetadataWarnings } from './metadata-header';
import { METADATA } from './metadata-header-fixture';

const roots: string[] = [];
beforeEach(() => resetMetadataWarnings());
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const signingSecret = 'metadata-header-test-secret-0123456789';
const disks: readonly (readonly [string, () => Promise<StorageDriver>])[] = [
  ['memory', async () => memoryStorageDriver({ signingSecret })],
  [
    'local',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'x-storage-metadata-'));
      roots.push(root);
      return localDriver({ root, signingSecret });
    },
  ],
];

const body = new TextEncoder().encode('x');
/** The `fake.*` lines `run` logged; every other line is some other test's business. */
async function warned(run: () => Promise<unknown>): Promise<readonly Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  const release = installLogSink((line) => lines.push(JSON.parse(line)));
  try {
    await run();
  } finally {
    release();
  }
  return lines.filter((line) => String(line['msg']).startsWith('fake.'));
}

describe.each(disks)('the %s disk', (name, open) => {
  test('keeps metadata s3 refuses, and says so once per field', async () => {
    const disk = await open();
    const put = () => disk.put('a.txt', body, { metadata: { title: 'żółw' } });
    const lines = await warned(async () => {
      expect((await put()).metadata).toEqual({ title: 'żółw' });
      await put();
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', msg: 'fake.storage.metadata' });
    expect(lines[0]?.['cause']).toContain(`the ${name} disk kept metadata s3 refuses`);
    expect(lines[0]?.['cause']).toContain("name 'title'");
    expect(lines[0]?.['fix']).toContain('encodeURIComponent');
  });

  test('says so of a streamed body and of a name that is no header', async () => {
    const disk = await open();
    const lines = await warned(async () => {
      await disk.putStream?.('b.txt', new Blob([body]).stream(), {
        maxBytes: 64,
        metadata: { 'title (draft)': 'plain' },
      });
    });
    expect(lines).toHaveLength(1);
  });

  test('is silent on metadata s3 takes', async () => {
    const disk = await open();
    const metadata = { title: encodeURIComponent('żółw'), uploadedBy: 'user-1' };
    expect(await warned(() => disk.put('c.txt', body, { metadata }))).toEqual([]);
  });
});

const verdictOf = async (run: () => Promise<unknown>): Promise<string> => {
  resetMetadataWarnings();
  let code: string | undefined;
  const lines = await warned(() =>
    run().catch((error: unknown) => {
      code = stringField(error, 'code');
    }),
  );
  return code ?? (lines.length === 0 ? 'taken' : 'warned');
};

// 34.0.0 refuses on every disk what s3 refuses, so the warning is due on exactly that, in
// production too: a local disk is a deployment's, and a file name a customer chose is in no test.
describe.each(['test', 'production'])('in %s', (environment) => {
  const before = Bun.env['ULTIMATE_ENV'];
  beforeEach(() => {
    Bun.env['ULTIMATE_ENV'] = environment;
  });
  afterEach(() => {
    if (before === undefined) delete Bun.env['ULTIMATE_ENV'];
    else Bun.env['ULTIMATE_ENV'] = before;
  });

  test.each(disks)('the %s disk warns of exactly what 34.0.0 refuses', async (_name, open) => {
    const disk = await open();
    const [put, streamed]: [unknown[], unknown[]] = [[], []];
    for (const [metadata] of METADATA) {
      put.push([metadata, await verdictOf(() => disk.put('a.txt', body, { metadata }))]);
      const options = { maxBytes: 64, metadata };
      const stream = new Blob([body]).stream();
      streamed.push([metadata, await verdictOf(() => disk.putStream('b.txt', stream, options))]);
    }
    expect(put).toEqual(METADATA.map((row) => [...row]));
    expect(streamed).toEqual(METADATA.map((row) => [...row]));
  });
});

test('s3 refuses the same metadata today', async () => {
  for (const [metadata, verdict] of METADATA) {
    const answer = await verdictOf(async () => objectHeaders({ metadata }));
    expect([metadata, answer]).toEqual([metadata, verdict === 'taken' ? 'taken' : 'X_INVARIANT']);
  }
});

test('the line says what 34.0.0 does and the edit, and never the value', async () => {
  const disk = memoryStorageDriver();
  const metadata = { title: 'poufne żółw' };
  const [line] = await warned(() => disk.put('a.txt', body, { metadata }));
  expect(line?.['cause']).toContain("name 'title'");
  expect(line?.['cause']).toContain('34.0.0 refuses the put() on every disk');
  expect(line?.['fix']).toContain('{ metadata: { title: encodeURIComponent(title) } }');
  expect(line?.['fix']).toContain('decodeURIComponent');
  expect(JSON.stringify(line)).not.toContain('poufne');
});
