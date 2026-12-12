### Fixed

- `x new`'s `docker/docker-compose.dev.yml` names its Compose project `<app>-dev`. Unnamed, Compose called every app's dev stack `docker`, so two apps' stacks on one machine were one project and the second `up` took over the first's containers. `x upgrade` adds the name to an existing app's file (`compose-dev-name`), from the root `package.json`'s `name`.
- After that upgrade, a dev stack already running is still the project `docker`, holding 5432, 4222 and 9000, and the named project starts on fresh storage: Postgres keeps its data in an anonymous volume the new containers do not attach, and `docker_s3bucket` is not `<app>-dev_s3bucket`. To keep that data:
  1. dump the database: `docker compose -p docker -f docker/docker-compose.dev.yml exec -T db pg_dump -U postgres -Fc <app> > dev.dump`;
  2. stop the old project without deleting volumes: `docker compose -p docker -f docker/docker-compose.dev.yml down` (never `-v`);
  3. copy the bucket: `docker run --rm -v docker_s3bucket:/from -v <app>-dev_s3bucket:/to alpine cp -a /from/. /to/`;
  4. start the named stack and restore: `docker compose -f docker/docker-compose.dev.yml up -d --wait`, then `docker compose -f docker/docker-compose.dev.yml exec -T db pg_restore -U postgres -d <app> --clean --if-exists < dev.dump`.
