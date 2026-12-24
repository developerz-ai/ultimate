// `x g job` lands a job on a queue the app's worker serves. A Deployment pinning `WORKER_QUEUES` to
// the app's `jobs.queues` claims exactly those, so a job left on `default` there is enqueued and
// never run — while the generator's own test went green on `default`.

import { describe, expect, test } from 'bun:test';
import { generate } from '../generate-files';
import { jobFiles } from './job';
import { servedJobQueue } from './job-queue';
import { taskFiles } from './task';

const target = { surfaceDir: 'apps/web/app', feature: 'links' } as const;

const contentsOf = (files: readonly { path: string; contents: unknown }[], suffix: string) => {
  const file = files.find((each) => each.path.endsWith(suffix));
  if (file === undefined || typeof file.contents !== 'string')
    return expect.unreachable(`no ${suffix} was emitted`);
  return file.contents;
};

describe('unit · servedJobQueue', () => {
  test("an app serving `default` (the config default) keeps the job's own default", () => {
    expect(servedJobQueue(['default'])).toBeUndefined();
    expect(servedJobQueue(['banks', 'default'])).toBeUndefined();
    expect(servedJobQueue([])).toBeUndefined();
    expect(servedJobQueue(undefined)).toBeUndefined();
  });

  test('an app whose worker serves only its own queues gets the first one it declared', () => {
    expect(servedJobQueue(['banks', 'banks-long'])).toBe('banks');
  });
});

describe('unit · the generated job names the served queue', () => {
  test('neutral job and its test: queue declared, and the test pins that queue', () => {
    const files = jobFiles('purge-orphans', { ...target, queue: 'banks' });
    expect(contentsOf(files, 'jobs/purge-orphans.ts')).toContain("  queue: 'banks',\n");
    expect(contentsOf(files, 'jobs/purge-orphans.job.test.ts')).toContain(
      "expect(described.queue).toBe('banks');",
    );
  });

  test("a task's job carries it too; no queue given is the bytes it always was", () => {
    const files = taskFiles('nightly', { ...target, queue: 'banks' });
    expect(contentsOf(files, 'jobs/nightly-job.ts')).toContain("  queue: 'banks',\n");
    const plain = jobFiles('purge-orphans', target);
    expect(contentsOf(plain, 'jobs/purge-orphans.ts')).not.toContain('queue:');
    expect(contentsOf(plain, 'jobs/purge-orphans.job.test.ts')).toContain(
      "expect(described.queue).toBe('default');",
    );
  });

  test('a queue name is emitted as a string literal, whatever it holds', () => {
    const files = jobFiles('purge-orphans', { ...target, queue: "o'brien" });
    expect(contentsOf(files, 'jobs/purge-orphans.ts')).toContain("  queue: 'o\\'brien',\n");
  });

  test('a line terminator in a queue name is escaped: both generated files still parse', () => {
    const files = jobFiles('purge-orphans', { ...target, queue: 'banks\nlong\r\t"x"\\' });
    const transpiler = new Bun.Transpiler({ loader: 'ts' });
    for (const suffix of ['jobs/purge-orphans.ts', 'jobs/purge-orphans.job.test.ts']) {
      const source = contentsOf(files, suffix);
      expect(() => transpiler.transformSync(source)).not.toThrow();
    }
    expect(contentsOf(files, 'jobs/purge-orphans.ts')).toContain(
      '  queue: \'banks\\nlong\\r\\t"x"\\\\\',\n',
    );
  });
});

describe('unit · x g passes the served queue through generate()', () => {
  test('job and task kinds carry jobQueue into the job file', () => {
    for (const kind of ['job', 'task'] as const) {
      const files = generate({ kind, name: 'nightly', feature: 'links', jobQueue: 'banks' });
      const job = files.find((file) => /\/jobs\/nightly(-job)?\.ts$/.test(file.path));
      expect(typeof job?.contents === 'string' ? job.contents : '').toContain(
        "  queue: 'banks',\n",
      );
    }
  });
});
