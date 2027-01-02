### Changed

- `@ultimat3/cache`: a fill that finds no generation for its tags in Redis begins them with one script an
  entity, and no longer with a `SET` a key. For a list tagged with 1,000 rows that is one command in place of
  1,001 before its load, and one round trip fewer for any cold fill.
- `@ultimat3/jobs`: once every job of a `jobBatch` has a row, its looks no longer ask which ones wait behind
  a cancelled run. On Redis that question went over every such run of the fleet, whatever its queue.
- `@ultimat3/jobs`: `JobDriver.enqueueMany` is handed a second argument by `jobBatch`, a step to put in the
  same write (`StepAlong`, on `@ultimat3/jobs/adapter`). A driver or a wrapper of your own may ignore it, and
  then works as before.

### Fixed

- `@ultimat3/jobs`: a job of a `jobBatch` is not sent again after a crash when it has finished and its row
  has been deleted by the retry. The jobs of one statement, and the record that they were sent, are now one
  write on Postgres, Redis and in memory. Nor is an input sent that another caller had queued, when that job's
  row is gone by the send. One case is left, and the wiki names it: one of the inputs meets a job that is
  queued already (another caller queued it just then, or, on Postgres, a cancel is undoing the last job of
  that key), and the worker dies, or the store fails, before that is on record. A send that fails leaves its
  step `started`, and the error on the job alone: it may have arrived all the same.
- `@ultimat3/jobs`: `x jobs retry --from-step` drops every step that came after the one it names, also one
  that began in the same millisecond, or on a worker whose clock is behind. Before, such a step kept its old
  result: a batch sent anew answered with the tally of the jobs before, and a label was kept that named a
  refunded charge. A step that ran beside the named one and began in its millisecond stays, as may a
  `waitForEvent`, and as do runs recorded before this release.
- `@ultimat3/jobs`: the failure of a run that undoes its steps reaches the error tracker as the undo begins,
  not once it is over. A worker killed in the middle of a refund, or stopped by a deploy while the undo waited
  for a step still at work, left a failure nobody was told of. A worker killed before the undo is on record
  still tells nobody of that attempt.
- `@ultimat3/jobs`: an execution cancelled on its last attempt says `stopReason: 'attempts-exhausted'` beside
  its outcome again, as it did before 33.5.
- `@ultimat3/jobs`: a driver of your own with long ids and no `holderIds` no longer fails a `jobBatch` for the
  size of its ids once the jobs are sent. They went on with nobody waiting for them.
- `@ultimat3/cache`: the in-process LRU counts the length of a row tag's id, twice, in what its bookkeeping
  may cost. A tier filled with very long ids holds fewer entries than before, and no longer more memory than
  it was given.
- `@ultimat3/cache`: an entry keeps tags of its own, in every tier and in `memorySemanticCache`. Changing the list
  or a tag a value was stored with, or the list of a hit, moved the count and hid the entry from a bust of its tag.
  A tag of a hit from the request memo or the LRU is frozen: writing to it, which the types refuse, is a `TypeError`.
