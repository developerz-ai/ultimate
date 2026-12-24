// The ci-alarm-repo codemod: the alarm job an older `x new` or `ci-weekly-schedule` wrote names its
// repository to `gh repo view`; an alarm the app wrote itself is not this one.

import { describe, expect, test } from 'bun:test';
import { CI_WORKFLOW_PATH } from '../templates/github/ci.yml';
import { ALARM_JOB } from '../templates/github/ci-schedule';
import { ALARM_REPO_EDIT, codemod } from './ci-alarm-repo';
import { memoryCodemodApp } from './codemod';

const older = `jobs:${ALARM_JOB.replace(ALARM_REPO_EDIT.to, ALARM_REPO_EDIT.from)}`;

describe('unit · codemod ci-alarm-repo', () => {
  test('the alarm 31.47 wrote becomes the one x new writes today, once', async () => {
    expect(older).not.toBe(`jobs:${ALARM_JOB}`);
    const app = memoryCodemodApp({ [CI_WORKFLOW_PATH]: older });
    expect(await codemod.run(app)).toEqual({ changed: [CI_WORKFLOW_PATH], skipped: [] });
    expect(app.files[CI_WORKFLOW_PATH]).toBe(`jobs:${ALARM_JOB}`);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test("no alarm, or one asking another way, is the app's; a reworded line is reported", async () => {
    const own = 'run: gh repo view "$GH_REPO" --json name\n';
    for (const files of [{}, { [CI_WORKFLOW_PATH]: own }]) {
      const app = memoryCodemodApp({ ...files });
      expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
      expect(app.files).toEqual(files);
    }
    const reworded = older.replace('issues_enabled="$(gh repo', 'on="$(gh repo');
    const app = memoryCodemodApp({ [CI_WORKFLOW_PATH]: reworded });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.diff).toContain('gh repo view "$GH_REPO"');
    expect(app.files[CI_WORKFLOW_PATH]).toBe(reworded);
  });
});
