### Fixed

- `x new`'s `docker/docker-compose.dev.yml` names its Compose project `<app>-dev`. Unnamed, Compose called every app's dev stack `docker`, so two apps' stacks on one machine were one project and the second `up` took over the first's containers. `x upgrade` adds the name to an existing app's file (`compose-dev-name`), from the root `package.json`'s `name`.
- After that upgrade, a dev stack already running is still the project `docker`: it holds 5432, 4222 and 9000, and its `docker_s3bucket` volume is not the named project's `<app>-dev_s3bucket`. Stop it without deleting data (`docker compose -p docker -f docker/docker-compose.dev.yml down`, never `-v`), and copy any objects you need from that volume before starting the named stack.
