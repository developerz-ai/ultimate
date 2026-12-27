### Fixed

- `@ultimat3/cli`: a run that waits in the queue of `x heavy run` and is suspended with Ctrl-Z lets the
  others pass, on Linux. At the head it held all of them up for as long as it stood. It keeps its place,
  and is first again once it goes on (#2021).
- `@ultimat3/cli`: a `--short` run that is suspended gives its place back: it is ended, with its command,
  83 seconds after it started. On a machine with one line it is an ordinary run and has no limit (#2021).
- `@ultimat3/cli`: `x heavy run` cuts the credentials its command is given out of the folder it names the
  run with, too, in the files of that queue and in `x heavy status` (#2021).
