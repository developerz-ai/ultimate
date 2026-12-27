// The `x upgrade` rows of the CLI catalog (`messages.ts` composes them): the hop walk, its stages
// and its `then:` lines. Data only — `msg()` is the one lookup.

export const UPGRADE_MESSAGES = {
  // `x kit` and its line in a hop's report: the managed agent files, written by the installed CLI.
  'cli.kit.current': 'agent kit is current ({count} managed file(s) already as rendered)',
  'cli.kit.wrote': 'agent kit refreshed: {count} file(s) written',
  'cli.upgrade.kit':
    'agent kit: {created} written, {updated} refreshed, {unchanged} already current',
  'cli.upgrade.kit.file': '  {action} {path}',
  'cli.upgrade.kit.unreported':
    'agent kit: the installed CLI has no x kit, so nothing was written — after the next hop run: {kit}',
  'cli.upgrade.kit.finding': 'agent kit, yours to resolve: {code} {at} — fix: {fix}',
  'cli.upgrade.atLatest': 'already at {version}, the newest release',
  'cli.upgrade.atTarget': 'already at {version}; {next} is the next release',
  'cli.upgrade.noApp.done':
    '{from} -> {to}: no app.config.ts, so no x verify ran; {count} script(s) passed',
  'cli.upgrade.noApp.none':
    '{from} -> {to}: nothing checked: no app.config.ts, and no typecheck or test script',
  'cli.upgrade.noApp.red': '{from} -> {to}: no app.config.ts, and a script failed: {names}',
  'cli.upgrade.scriptRed': 'failed, re-run it: bun run {name}',
  'cli.upgrade.then.atTarget':
    'nothing to do at {version}; a bare x upgrade --json takes the next release, {next}',
  'cli.upgrade.then.dryRunNoApp':
    'no app.config.ts, so on a clean tree x upgrade --json moves the pins and runs {scripts} in place of x verify',
  'cli.upgrade.then.noProof':
    'nothing checked this hop: confirm {to} works by hand, commit it, then re-run x upgrade --json for the next one',
  'cli.upgrade.then.scriptsGreen':
    'the scripts passed, which is less than x verify would say: review the diff, commit this hop to {to}, then re-run x upgrade --json for the next one',
  'cli.upgrade.then.scriptsRed':
    'read the section, make each failed script pass, commit this hop to {to}, then re-run x upgrade --json for the next one',
  'cli.upgrade.agentsMd.link':
    'AGENTS.md: byte-identical to CLAUDE.md, so this hop makes it a symlink to it',
  'cli.upgrade.agentsMd.differs':
    'AGENTS.md: differs from CLAUDE.md, left alone. Merge what only AGENTS.md says into CLAUDE.md, then: ln -sf CLAUDE.md AGENTS.md',
  'cli.upgrade.bunEdited': 'bun floor: {path} {from} -> {to}',
  'cli.upgrade.bunManual': 'bun floor, by hand: {path}:{line} — {why}',
  'cli.upgrade.typescript':
    'typescript, by hand: {file} declares {from}, below the {to} the framework is checked with — run: {fix}',
  'cli.upgrade.done': '{from} -> {to}: the gate is green',
  'cli.upgrade.doneScoped':
    '{from} -> {to}: green on {only} only — NOT THE FULL GATE; not run: {notRun}',
  'cli.upgrade.notRun':
    'not run by this hop, so not proven yet — CI, or this machine, owes: x verify --only {steps} --json',
  'cli.upgrade.then.scoped':
    'review the diff and commit this hop to {to}; it is done only once x verify --only {steps} --json (or a bare x verify) is green on it, in CI or here, then re-run x upgrade --json for the next one',
  'cli.upgrade.dryRun': '{from} -> {to}: nothing written, no gate run',
  // `upgrade-breaking-plan-read.ts`: `x upgrade --plan`, the hop's breaking entries one by one.
  'cli.upgrade.plan':
    '{from} -> {to}: {count} breaking entr(y/ies), {manual} by hand, {codemod} by a codemod; nothing written, no gate run',
  // `--plan --to` several majors ahead: the walk, then one `cli.upgrade.plan` line per hop.
  'cli.upgrade.plan.walk':
    '{from} -> {to} in {hops} hops, one major each: {count} breaking entr(y/ies), {manual} by hand, {codemod} by a codemod; nothing written, and a run takes the first hop alone',
  'cli.upgrade.plan.unread': '{from} -> {to}: breaking entries not listed — {reason}; run: {fix}',
  'cli.upgrade.plan.noSection':
    'this CLI ships no "{title}" walkthrough: it predates the release that wrote it',
  'cli.upgrade.plan.noTable':
    '"{title}" walks its entries as prose, not a numbered table, so read it whole',
  'cli.upgrade.plan.manual': 'entry {entry}, by hand: {surface} — in {files}',
  'cli.upgrade.plan.codemod': 'entry {entry}, codemod {codemods}: {surface} — in {files}',
  'cli.upgrade.plan.noFiles': 'no tracked file spelling its names',
  'cli.upgrade.plan.notSearched':
    'not searched: its surface names nothing an app spells alone — find each call by hand',
  'cli.upgrade.plan.searchFailed':
    'files unknown: git grep could not search the tree — run git grep -n -w <name> -- . yourself',
  'cli.upgrade.guard': 'guard, yours to take or leave: {fix}',
  'cli.upgrade.advice': 'advice, no edit is owed: {cause} — to have it: {fix}',
  'cli.upgrade.doctorWarning': 'doctor warning: {code}, red on the next major — fix: {fix}',
  'cli.upgrade.guardInstalled':
    'guard installed: guards/{name}.ts, from this release (delete the file to drop the rule)',
  'cli.upgrade.guardWithheld':
    'guard not installed, the tree breaks it in {count} place(s) — yours to take: {fix}',
  'cli.upgrade.guardUnmeasured':
    'guard not installed, its findings could not be counted — yours to take: {fix}',
  'cli.upgrade.coverage':
    'coverage floor: {file} {fromLines} / {fromFuncs} -> {toLines} / {toFuncs}, measured {lines}% / {funcs}% after the Bun floor moved — review the why',
  'cli.upgrade.coverageRaised':
    "coverage floor raised: {file} {fromLines} / {fromFuncs} -> {toLines} / {toFuncs}, measured {lines}% / {funcs}% by this hop's unit run (X_COVERAGE_FLOOR_STALE) — it may only rise",
  'cli.upgrade.coverageRejudged':
    '{summary}; the coverage floor rose to what unit measured, and unit re-run: {unit}',
  'cli.upgrade.exerciseFloor':
    'exercise floor: {file} "exercise" {figures}, measured by this hop\'s x exercise — it may only fall',
  'cli.upgrade.coverage.unpinned': 'no engines.bun',
  'cli.upgrade.coverage.why':
    'Rebaselined {date} by x upgrade to {release}: Bun {bunFrom} -> {bunTo}, with no test or source changed, measured {lines}% of lines and {funcs}% of functions, so the floor moves from {fromLines} / {fromFuncs} to {toLines} / {toFuncs}.',
  'cli.upgrade.read': 'read: {title} — {url}',
  'cli.upgrade.red': '{from} -> {to}: not done, the gate says: {summary}',
  'cli.upgrade.stillRunning': 'x upgrade: still in {stage} ({elapsed})',
  'cli.upgrade.then': 'then: {then}',
  'cli.upgrade.then.atLatest':
    'nothing to do: this app is on {version}, and no newer release is published',
  'cli.upgrade.then.dryRun': 'on a clean tree, run the hop: x upgrade --json',
  'cli.upgrade.then.last':
    'review the diff and commit this hop to {to}: it is the newest release, so the walk is over',
  'cli.upgrade.then.red':
    'read the section, close each finding by its fix, re-check with x verify --json, commit this hop to {to}, then re-run x upgrade --json for the next one',
  'cli.upgrade.then.walk':
    'review the diff and commit this hop to {to}, then re-run x upgrade --json to take the next one, {next}',
  // `upgrade-report.ts` / `cmd-upgrade-codemods.ts`: the codemods a hop applied, and what they left.
  'cli.upgrade.codemods.declined':
    'codemod {id}: {count} file(s) declined in x.verify.json "codemodsDeclined" — offered again only when its change moves',
  'cli.upgrade.codemods.declinedPreview':
    'codemod {id}: {count} file(s) would be declined in x.verify.json "codemodsDeclined" — --dry-run wrote nothing',
  'cli.upgrade.codemods.done':
    '{count} codemod(s) after {from} up to {to}: {changed} file(s) changed, {skipped} left for you',
  'cli.upgrade.codemods.dryRun':
    '{count} codemod(s) after {from} up to {to} would change {changed} file(s) and leave {skipped} for you; nothing written',
  'cli.upgrade.codemod':
    'codemod {id} ({since}): {changed} changed, {skipped} left for you — {summary}',
  'cli.upgrade.codemod.changed': '  changed: {path}',
  'cli.upgrade.codemod.skipped': '  left for you: {path} — {reason}',
  'cli.upgrade.codemods.failed':
    'codemods not applied: the installed CLI answered {code}: {cause} — fix: {fix}',
  'cli.upgrade.codemods.fromDriver':
    'the installed CLI applies no codemods of its own, so this CLI applied its list',
  // `upgrade-report.ts`: a workaround the hop's framework made unnecessary (`doctor-superseded.ts`).
  'cli.upgrade.superseded': 'superseded workaround{at}: {cause} — fix: {fix}',
} as const;
