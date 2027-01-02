### Fixed

- `@ultimat3/db`: after `x db gen --merge-fork`, the merge's `.snapshot.json` and the next migration's hold the tables that changed, and `x db gen` names only those. The merge wrote each table's indexes, checks and foreign keys in order of name and the next migration wrote them as the entity declares them, so both held every table of the app, several hundred kilobytes each. A file that is written stays as it is. If the newest one came from such a merge, the next migration holds every table once more.
