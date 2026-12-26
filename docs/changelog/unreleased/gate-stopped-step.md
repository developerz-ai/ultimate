### Added

- `@ultimat3/cli`: a test step that `x verify` stops says how far it got: how many files had finished and with what verdict, which were cut, how many never started. `--json` has it for every file, in `meta.fileOutcomes`, and added up in `meta.fileCounts`; `meta.fileInventoryComplete` is false when the list may lack some of the suite's files, and the `fix:` is then the whole step. What the step printed is in a file under `.x/verify-stopped/` that the finding names, up to 4,000,000 characters (past that its middle is cut) and for its owner alone to read; the output below the finding is its last 4,000 characters, and the verdicts of the first files were not in it (#1901).

### Fixed

- `@ultimat3/cli`: the `fix:` of a stopped step no longer suggests that one file closes the gap when others had failed or never started. It runs the interrupted file alone only when every other one had finished without a failure (#1901).
- `@ultimat3/cli`: a stopped `--parallel` run named files as interrupted that had never started. Bun starts a worker again for each one the gate kills, and the file handed to that one was counted too.
- `@ultimat3/cli`: everything a stopped step repeats of what its children printed has its credentials cut, as its cause already had: the output shown, the names of the failed tests, the last line, the kept file, and the path of a test file with the value of a secret variable in it, for which the `fix:` is the whole step. A variable that only the step's children were given counts too. That includes a value under a quoted JSON key, the whole word after `--password`, a comma in it or not, and a private key or a value of several lines. A last line that is known only in part is not shown, and the finding says so.
