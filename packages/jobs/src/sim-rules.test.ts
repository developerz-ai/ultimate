// Every rule the simulator judges by is a sentence somebody published: read back from the file it is
// quoted from, so a promise reworded or withdrawn turns red here before it misjudges a run.

import { describe, expect, test } from 'bun:test';
import { SIM_RULES } from './sim-rules-fixture';

const ROOT = `${import.meta.dir}/../../..`;

/** One line of words: a comment's markers and every line break gone, markdown's own `**` kept. */
const flat = (text: string): string =>
  text.replace(/^\s*(?:\/\/|\/\*\*?|\*(?!\*))/gm, ' ').replace(/\s+/g, ' ');

describe('the promises a simulated run is held to', () => {
  for (const [rule, { file, promise }] of Object.entries(SIM_RULES)) {
    test(`${rule} is promised in ${file}`, async () => {
      expect(flat(await Bun.file(`${ROOT}/${file}`).text())).toContain(promise);
    });
  }
});
