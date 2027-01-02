### Highlights

- An app in a GitHub repository goes online with one file and one click, and every push after that deploys: [Deploy to Render](https://github.com/developerz-ai/ultimate/wiki/Deploy-To-Render). Its actions are then tools for your AI client: [Connect an AI client](https://github.com/developerz-ai/ultimate/wiki/MCP-And-AI#connect-an-ai-client-to-a-deployed-app).

### Added

- [Deploy to Render](https://github.com/developerz-ai/ultimate/wiki/Deploy-To-Render): the `render.yaml`, the button, checking the release, the first account. CI runs the file in containers for every change to code or to the page; nobody has run it on Render yet, and the page says what only an account can answer.
- `x token create --user` takes an account's address as well as its id, and the key acts in that account's org when `--org` is not given.
- `ULTIMATE_SECRETS_KEY` may be 32 bytes in base64, which is what a host that generates the value writes, as well as 64 hex characters.

### Changed

- `x new`: `docker/Dockerfile` ends in `CMD`, no longer `ENTRYPOINT`. A host that keeps an image's entrypoint handed it the release command as arguments, so `env ROLE=migrate bun apps/web/server.ts` started a server and migrated nothing. `x upgrade` changes that one word in an app that still has the shipped line. Where a test of the app expects the older line, it changes nothing, names the test and prints the diff. Compose and the chart set `ROLE` and are not affected.

### Fixed

- `x new`: an API key that belongs to a person does over `/mcp` what that person's roles allow. It listed every tool and was refused by each, because only permissions held directly were counted. An app you have: `x upgrade` leaves it, since the keys you gave out could then do more; if you want that, pass `grantsOf` to `apiKeyResolver` in `apps/web/app/auth/agent-token.ts`, as [the page](https://github.com/developerz-ai/ultimate/wiki/MCP-And-AI#connect-an-ai-client-to-a-deployed-app) says.
- `x deploy verify --url` is green for an image built without `BUILD_ID`, which is every image a host builds from the Dockerfile itself. The id such an image computed at boot counted the framework's own hourly sweep and was never the one in `x.manifest.json`.
- `x new`: the release command in `docker/README.md` is one a host can run without a shell.
