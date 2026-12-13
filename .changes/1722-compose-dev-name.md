### Fixed

- `x new`'s `docker/docker-compose.dev.yml` names its Compose project `<app>-dev`. Unnamed, Compose called every app's dev stack `docker`, so two apps' stacks on one machine were one project and the second `up` took over the first's containers. `x upgrade` adds the name to an existing app's file (`compose-dev-name`), from the root `package.json`'s `name`.
- After that upgrade, a dev stack already running is still the project `docker`, holding 5432, 4222 and 9000, and the named project starts on fresh storage: Postgres keeps its data in an anonymous volume the new containers do not attach, and `docker_s3bucket` is not `<app>-dev_s3bucket`. To keep that data, **stop the app and every other database writer before taking the dump and keep them stopped until the restore succeeds**:
  1. **Stop the app and all database writers** before taking the dump. Ensure no other process is writing to the database; keep them stopped through the dump and restore.
  2. **Dump the database using the compose-configured name**: read `POSTGRES_DB` from `docker/docker-compose.dev.yml` — it can differ from `<app>`. Dump to a temp file and only rename it to `dev.dump` when `pg_dump` exits 0, so a failed dump never leaves a `dev.dump` behind:
     `DB_NAME=$(grep 'POSTGRES_DB' docker/docker-compose.dev.yml | sed 's/.*= //') && docker compose -p docker -f docker/docker-compose.dev.yml exec -T db pg_dump -U postgres -Fc "$DB_NAME" > dev.dump.tmp && mv dev.dump.tmp dev.dump`;
     If `pg_dump` fails, `dev.dump` is absent and the procedure stops — do **not** proceed to `down`.
  3. **Bring the old stack down** only after a successful dump. Since writers are already stopped, `down` runs safely with no writes occurring between the dump and teardown:
     `docker compose -p docker -f docker/docker-compose.dev.yml down` (never `-v`).
  4. copy the bucket: `docker run --rm -v docker_s3bucket:/from -v <app>-dev_s3bucket:/to alpine cp -a /from/. /to/`;
  5. start the named stack and restore: `docker compose -f docker/docker-compose.dev.yml up -d --wait`, then `docker compose -f docker/docker-compose.dev.yml exec -T db pg_restore -U postgres -d <app> --clean --if-exists < dev.dump`.
