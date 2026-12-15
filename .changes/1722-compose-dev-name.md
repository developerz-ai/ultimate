### Fixed

- `x new`'s `docker/docker-compose.dev.yml` names its Compose project `<app>-dev`. Unnamed, Compose called every app's dev stack `docker`, so two apps' stacks on one machine were one project and the second `up` took over the first's containers. `x upgrade` adds the name to an existing app's file (`compose-dev-name`), from the root `package.json`'s `name`.
- After that upgrade, a dev stack already running is still the project `docker`, holding 5432, 4222 and 9000, and the named project starts on fresh storage: Postgres keeps its data in an anonymous volume the new containers do not attach, and `docker_s3bucket` is not `<app>-dev_s3bucket`. To keep that data, **stop the app and every other database writer before taking the dump and keep them stopped until the restore succeeds**:
  1. **Stop the app and all database writers** before taking the dump. Ensure no other process is writing to the database; keep them stopped through the dump and restore.
  2. **Dump the database using the running container's `POSTGRES_DB`**, which can differ from `<app>`. Move any existing `dev.dump` aside first. Dump to a temp file and rename it only after success:
     `docker compose -p docker -f docker/docker-compose.dev.yml exec -T db sh -c 'test -n "$POSTGRES_DB" && esc=$(printf %s "$POSTGRES_DB" | sed "s/\\\\/\\\\\\\\/g; s/$(printf "\047")/\\\\$(printf "\047")/g") && exec pg_dump -U postgres -Fc "dbname=$(printf "\\047%s\\047" "$esc")"' > dev.dump.tmp && mv dev.dump.tmp dev.dump`;
     If the command fails, discard `dev.dump.tmp` and stop. Do **not** proceed to `down` without a successful dump.
  3. **Bring the old stack down** only after a successful dump. Since writers are already stopped, `down` runs safely with no writes occurring between the dump and teardown:
     `docker compose -p docker -f docker/docker-compose.dev.yml down` (never `-v`).
  4. copy the bucket: `docker run --rm -v docker_s3bucket:/from -v <app>-dev_s3bucket:/to alpine cp -a /from/. /to/`;
  5. Start only the named project's database: `docker compose -f docker/docker-compose.dev.yml up -d --wait --no-deps db`. If `db` needs other services, start only its non-writing dependencies first; keep all writers stopped.
  6. Restore to the named container's own `POSTGRES_DB`: `docker compose -f docker/docker-compose.dev.yml exec -T db sh -c 'test -n "$POSTGRES_DB" && esc=$(printf %s "$POSTGRES_DB" | sed "s/\\\\/\\\\\\\\/g; s/$(printf "\047")/\\\\$(printf "\047")/g") && exec pg_restore -U postgres --clean --if-exists --dbname="dbname=$(printf "\\047%s\\047" "$esc")"' < dev.dump`. If it fails, stop and resolve the error before starting any writer.
  7. After the restore succeeds, start the remaining services: `docker compose -f docker/docker-compose.dev.yml up -d --wait`.
