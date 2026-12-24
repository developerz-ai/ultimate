// 33.2.0: the weekly alarm in `x new`'s ci.yml names its repository. `gh repo view` reads no
// `GH_REPO` and the job checks nothing out, so it exited 1 before it could open an issue: every app
// `ci-weekly-schedule` or `x new` gave the alarm has one that never spoke.

import { CI_WORKFLOW_PATH } from '../templates/github/ci.yml';
import type { Codemod } from './codemod';
import { editSnippets } from './engine-edits';

const ASKED = 'gh repo view --json hasIssuesEnabled';
const LOOKUP = `          issues_enabled="$(${ASKED} --jq .hasIssuesEnabled)"\n`;

export const ALARM_REPO_EDIT = {
  from: LOOKUP,
  to: `          # The repository by name: \`gh repo view\` does not read GH_REPO, and there is no checkout.\n${LOOKUP.replace(ASKED, 'gh repo view "$GH_REPO" --json hasIssuesEnabled')}`,
};

export const codemod: Codemod = {
  id: 'ci-alarm-repo',
  since: '33.2.0',
  summary: `${CI_WORKFLOW_PATH}: the weekly alarm names its repository to gh repo view, which failed without a checkout, so it can open its issue`,
  async run(app) {
    // An alarm of the app's own, or none: not this line, so nothing to say.
    if ((await app.read(CI_WORKFLOW_PATH))?.includes(ASKED) !== true) {
      return { changed: [], skipped: [] };
    }
    return editSnippets(app, CI_WORKFLOW_PATH, [ALARM_REPO_EDIT]);
  },
};
