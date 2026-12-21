// The procfs reader `x retire` binds its signals to: the start time counted past a `comm` that holds
// spaces and parentheses, SIGUSR2's bit in `SigCgt`, and no facts for what it cannot read.

import { describe, expect, test } from 'bun:test';
import { parseProcFacts, readProcFacts } from './cmd-retire-proc';

// Fields 3..22 after `(comm)`: state, then 18 fields, then starttime (here 777).
const STAT = '42 (a) (b c) S 1 42 42 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 777 1000 10';

describe('unit · x retire procfs facts', () => {
  test('starttime is counted from the last `)`, and armed is SIGUSR2 in SigCgt', () => {
    expect(parseProcFacts(STAT, 'Name:\tx\nSigCgt:\t0000000160000cf8\n')).toEqual({
      start: '777',
      armed: true,
    });
    // The same mask without bit 11: SIGUSR1 (bit 9) caught is no retire.
    expect(parseProcFacts(STAT, 'SigCgt:\t00000001600004f8\n')).toEqual({
      start: '777',
      armed: false,
    });
  });

  test('anything unparsed is no facts, never a guess', () => {
    expect(parseProcFacts('garbage', 'SigCgt:\t0000000000000800\n')).toBeUndefined();
    expect(parseProcFacts(STAT, 'Name:\tx\n')).toBeUndefined();
  });

  test.skipIf(process.platform !== 'linux')(
    'reads a live pid, and nothing for a gone one',
    async () => {
      const self = await readProcFacts(process.pid);
      expect(self?.start).toMatch(/^\d+$/);
      const child = Bun.spawn([process.execPath, '-e', '']);
      await child.exited;
      expect(await readProcFacts(child.pid)).toBeUndefined();
    },
  );
});
