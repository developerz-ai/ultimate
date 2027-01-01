### Fixed

- `@ultimat3/cli`: `x doctor` counts the LISTEN session that every serving role holds beside its pool when `database.rowSecurity` is on, unless `DATABASE_POOLER=transaction`, behind which only a worker has one. It counted one for the worker alone, so a `max_connections` or a role limit sized by it was one connection too low for each process of every other role. If you sized yours by it, run `x doctor` again and compare ([Deployment](https://github.com/developerz-ai/ultimate/wiki/Deployment)).
