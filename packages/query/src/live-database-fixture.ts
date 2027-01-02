// Single responsibility: a Postgres database of its own for one live suite. In the server's own one, two
// runs at once dropped each other's table between an insert and the read of it. Test-only, off `index.ts`.

import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import { postgresClient, raw } from '@ultimat3/db';

/** Unset, every live suite skips. Never `DATABASE_URL`: these suites create and drop databases. */
export const LIVE_URL = Bun.env['TEST_DATABASE_URL'] ?? '';

/** For the `beforeAll` that opens one: past Bun's five seconds on a machine whose disk is busy. */
export const LIVE_SETUP_MS = 60_000;

export interface LiveDatabase {
  readonly url: string;
  /** After the suite's own connections are closed. */
  drop(): Promise<void>;
}

export async function liveDatabase(tag: string): Promise<LiveDatabase> {
  const name = probeDatabaseName(`x_query_${tag}`);
  const admin = postgresClient({ url: LIVE_URL, applicationName: 'query-live-admin' });
  try {
    // What a run that was cut off left on the server: its `afterAll` never came.
    await sweepProbeDatabases(
      { query: (text, values) => admin.query({ text, values: [...values] }) },
      name,
    );
    await admin.execute(raw(`create database ${name}`));
  } catch (error) {
    // The suite gets no handle to close it by.
    await admin.close();
    throw error;
  }
  const own = new URL(LIVE_URL);
  own.pathname = `/${name}`;
  return {
    url: own.href,
    async drop() {
      try {
        await admin.execute(raw(`drop database if exists ${name} with (force)`));
      } finally {
        await admin.close();
      }
    },
  };
}
