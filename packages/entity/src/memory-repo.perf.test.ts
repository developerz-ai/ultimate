// The memory driver is the default dev and test driver, so its cost curve is a product property:
// `findById` filtered and sorted the whole table (6.49 ms at 20k rows), which made a test walking a
// table by id quadratic. Measured as a RATIO between two table sizes, never an absolute time, so a
// slow CI runner moves both sides alike and the test still fails only on a change of shape.
// Both sizes are sampled in the same rounds, in alternating order: an un-warmed small table pays
// for GC and JIT while a warmed large table coasts on them otherwise, and a loaded runner reports
// a 100x keyed read as a 5.3x one. Sampling both the same way compares the shapes, not their
// warmup.
import { afterAll, expect, test } from 'bun:test';
import { integer, uuid } from './columns';
import { entity } from './entity';
import { memoryRepo } from './memory-repo';
import { clearRegistry } from './registry';

afterAll(() => {
  clearRegistry();
});

const items = entity('memory_perf_items', {
  columns: { id: uuid().primaryKey(), rank: integer() },
});

const idAt = (n: number): string => `00000000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;

/** A seeded table whose keyed reads have already paid for first-use JIT and allocation. */
const warmed = async (size: number) => {
  const repo = memoryRepo(items);
  await repo.insertAll(Array.from({ length: size }, (_, n) => ({ id: idAt(n), rank: n })));
  for (let n = 0; n < 200; n += 1) await repo.findById(idAt((n * 97) % size));
  return repo;
};

/** Total milliseconds of 200 reads over `repo`, including the sentinel checks. */
const sample = async (repo: Awaited<ReturnType<typeof warmed>>, size: number): Promise<number> => {
  const started = performance.now();
  for (let n = 0; n < 200; n += 1) {
    const found = await repo.findById(idAt((n * 97) % size));
    if (found === null || found.rank !== (n * 97) % size) {
      expect.unreachable('a stored row was not found');
    }
  }
  return performance.now() - started;
};

test('findById does not grow with the table', async () => {
  const small = await warmed(200);
  const large = await warmed(20_000);
  const totals = { small: 0, large: 0 };
  for (let round = 0; round < 5; round += 1) {
    // Alternate which size is read first: contention and JIT must not favour one side every round.
    for (const size of round % 2 === 0 ? [200, 20_000] : [20_000, 200]) {
      totals[size === 200 ? 'small' : 'large'] +=
        size === 200 ? await sample(small, size) : await sample(large, size);
    }
  }

  // 100x the rows. A scan-and-sort is ~100x slower (and more); a keyed read stays within noise.
  expect(totals.large / totals.small).toBeLessThan(5);
}, 60_000);
