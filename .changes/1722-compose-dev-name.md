### Fixed

- `x new`'s `docker/docker-compose.dev.yml` names its Compose project `<app>-dev`. Unnamed, Compose called every app's dev stack `docker`, so two apps' stacks on one machine were one project and the second `up` took over the first's containers. `x upgrade` adds the name to an existing app's file (`compose-dev-name`).
