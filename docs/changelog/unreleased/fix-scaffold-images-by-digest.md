### Changed

- `x new` and `create-ultimate`: `postgres`, `redis` and `nats` in `docker/docker-compose.dev.yml` and
  `docker/docker-compose.test.yml` are named by their tag and its digest, as the storage image and the
  production database already were. Every machine and every CI run starts the same servers, on amd64
  and arm64, and the app's own Dependabot entry moves them. An app that exists keeps the images it
  names: `x upgrade` does not change them.
