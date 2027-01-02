# Deploy to Render

One file in your repository, one click, then every push deploys. `render.yaml` names the web
service, the worker, the database and the secrets; Render builds the `docker/Dockerfile` the app
already has. The file is yours, pasted from this page: the framework ships no host config, no
generator and no adapter ([Deploy recipes](Deploy-Recipes)).

`As of 2027-01-01` — **run in containers, not on Render**. For every change to code or to this page,
CI takes the file below off it, builds and starts a fresh scaffold as it says, on a Postgres 18, and
connects an MCP client to the result
([`docker/deploy-proof/render.sh`](https://github.com/developerz-ai/ultimate/blob/main/docker/deploy-proof/render.sh)).
What only an account can answer: [the last section](#what-still-needs-a-real-account).

## The path, start to finish

| # | Do | Where |
|---|---|---|
| 1 | `bunx create-ultimate myapp`, `cd myapp && bun run setup`, then `git add -A && git commit -m "setup"`: the lockfile, the first migration and the manifest are files of the repository | a terminal, or a coding agent |
| 2 | paste [`render.yaml`](#renderyaml) at the root, every `myapp` replaced by your app's name | the same |
| 3 | paste [the button](#the-button) into `README.md`; push to GitHub | the same |
| 4 | click the button, read the list and its monthly price, **Deploy Blueprint**. Connect your GitHub account to Render, for a public repository too: without it Render sees no push. A private one also needs [Render's GitHub App](https://github.com/apps/render) | the repository's page |
| 5 | wait until every service says *Live*; open the web service's `https://….onrender.com` address | Render |
| 6 | [check the release](#check-the-release) | the web service's **Shell** page |
| 7 | [connect an AI client](MCP-And-AI#connect-an-ai-client-to-a-deployed-app): the app's own actions become tools | the same Shell, then your AI client |

From then on a push to the branch deploys by itself, once its CI is green. Nothing to run.

## render.yaml

```yaml
# yaml-language-server: $schema=https://render.com/schema/render.yaml.json
services:
  # Pages, actions, uploads and POST /mcp.
  - type: web
    name: myapp
    runtime: docker
    plan: 0.5c-512mb
    dockerfilePath: docker/Dockerfile
    dockerContext: .
    autoDeployTrigger: checksPass
    preDeployCommand: env ROLE=migrate bun apps/web/server.ts
    healthCheckPath: /readyz
    maxShutdownDelaySeconds: 40
    envVars:
      - key: ROLE
        value: web
      - key: APP_URL
        fromService:
          type: web
          name: myapp
          envVarKey: RENDER_EXTERNAL_URL
      - key: TRUSTED_PROXY_HOPS
        value: '3'
      - key: DATABASE_URL
        fromDatabase:
          name: myapp-db
          property: connectionString
      - fromGroup: myapp-env

  # Jobs and mail. Without it both wait in the database, unsent.
  - type: worker
    name: myapp-worker
    runtime: docker
    plan: 0.5c-512mb
    dockerfilePath: docker/Dockerfile
    dockerContext: .
    autoDeployTrigger: checksPass
    preDeployCommand: env ROLE=migrate bun apps/web/server.ts
    maxShutdownDelaySeconds: 40
    envVars:
      - key: ROLE
        value: worker
      - key: DATABASE_URL
        fromDatabase:
          name: myapp-db
          property: connectionString
      - fromGroup: myapp-env

databases:
  - name: myapp-db
    plan: 0.1c-256mb
    postgresMajorVersion: '18'
    ipAllowList: []

# One copy for every service: a cursor the web role signs is one the worker can read.
envVarGroups:
  - name: myapp-env
    envVars:
      - key: ULTIMATE_ENV
        value: production
      - key: ULTIMATE_CURSOR_SECRET
        generateValue: true
      - key: STORAGE_SIGNING_SECRET
        generateValue: true
      - key: SESSION_SECRET
        generateValue: true
      - key: ULTIMATE_SECRETS_KEY
        generateValue: true
```

| Line | Why |
|---|---|
| `plan: 0.5c-512mb` | the smallest plan with a pre-deploy command and a Shell. The free web plan has neither, so nothing would apply the migrations. A `web` and a `worker` each sit under 100 MB idle |
| `autoDeployTrigger: checksPass` | a push deploys after the `ci` workflow `x new` wrote is green, so a commit that fails its gate never reaches people. A repository that runs no checks deploys nothing: say `commit` there |
| `preDeployCommand` on both | each service rolls by itself, so each waits for the schema. Two at once serialise on the migration lock |
| `env ROLE=migrate …` | the command is run without a shell, where a bare `ROLE=migrate` is the name of a program |
| `healthCheckPath: /readyz` | 503 until the app can serve, and from the first instant of a drain |
| `maxShutdownDelaySeconds: 40` | 5 s readiness grace, 25 s drain, 10 s margin. Raise it with `drain.deadlineMs`; Render's ceiling is 300 |
| `TRUSTED_PROXY_HOPS: '3'` | the proxies between a visitor and the app. Unset, every visitor has the same address and shares one allowance, so one robot locks everybody out. Render documents no number; 3 is what [a customer measured](https://community.render.com/t/what-number-of-proxies-sit-in-front-of-an-express-app-deployed-on-render/35981): [check it](#count-the-proxies) |
| `ipAllowList: []` | the database answers on Render's private network alone |
| `generateValue: true` | Render makes the value; no person, repository or model ever holds it |
| no `PORT` | Render injects it, and the web role binds exactly it |
| no `BUILD_ID` | unset, the boot computes the id `x deploy verify` expects |

**The Dockerfile declares `CMD`, not `ENTRYPOINT`.** `x new` has written `CMD` since 2027-01. An app
from before has `ENTRYPOINT ["bun", "apps/web/server.ts"]` as its last line: `bunx x upgrade` changes
that one word where the file starts nothing else and no test of the app expects the older line, and by
hand it is the same edit. Look at the line before you deploy. Behind an `ENTRYPOINT`, a platform that hands the pre-deploy command over as arguments starts
a web server instead of the migration, and the deploy waits until it times out.

### When the app has more

| The app | Change |
|---|---|
| sends no mail and enqueues no job | delete the `worker` service; `x deploy verify --idle-ok default` stays green until the day a job waits |
| declares a `task()` (`tasks` in `x.manifest.json` is not empty) | copy the `worker` service as `myapp-scheduler` with `ROLE` set to `scheduler`. It only enqueues: keep the worker |
| takes uploads | the local disk is emptied by every deploy. [Ask for](#a-value-only-you-have) `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` |
| has a `secrets.enc.json` | `ULTIMATE_SECRETS_KEY` must be the key that sealed it: take it out of the group, [ask for it](#a-value-only-you-have) and paste the content of `.secrets.key` |
| has `pwa.push` on | [ask for](#a-value-only-you-have) `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`, and paste the pair `bunx x vapid create` makes |
| requires a key of its own in `envSchema` | [ask for it](#a-value-only-you-have) |
| has a custom domain | give `APP_URL` a plain `value: https://www.example.com` |
| uses live queries or channels | needs the `sync` role as a public service of its own, named to the pages by `SYNC_URL` ([Deployment](Deployment#routing-a-proxy-to-the-sync-role)). Not in this file and not proven here. A new app uses none |

### A value only you have

```yaml
      - key: S3_SECRET_ACCESS_KEY
        sync: false
```

Under `envVars` of **every service**, `web` and `worker` alike, never under `envVarGroups`:
[Render takes no `sync: false` in a group](https://render.com/docs/blueprint-spec.md). It asks for
each one while it creates the service, and only then. On a service that exists already, Render ignores
the line: type the value on the service's **Environment** page.

## The button

```markdown
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/<you>/myapp)
```

It is for the owner of the repository. Whoever clicks it gets a copy of their own, on their own
account, and that copy follows your pushes too.

## Check the release

On the web service's **Shell** page, where the address and the database are already set:

```sh
bunx x deploy verify --url "$APP_URL"
```

Green: the public address served this build for a minute without a gap, and a live worker claims
every queue. Red names what is missing and the command that fixes it
([`x deploy verify`](CLI-Reference-Ship#x-deploy-verify)). The same command from a laptop, in the
app's directory, checks the build alone: the database refuses outside connections.

**The build id is the manifest's.** A push that changes no route, action, job or schema keeps it, so
after such a push the id proves the app is up and not which commit is: the service's *Deploys* page
names the commit.

### Count the proxies

Once, from any computer, with your own address:

```sh
for n in 1 2 3; do
  curl -s -o /dev/null -D - -X POST https://<host>/mcp -H "x-forwarded-for: 203.0.113.$n" | grep -i ratelimit-remaining
done
```

| The three numbers | `TRUSTED_PROXY_HOPS` is |
|---|---|
| go down: 119, 118, 117 | not too high: the address you made up was not believed |
| stay at 119 | too high: a visitor chooses their own address. Lower it by one, push, ask again |

Too low looks like `429` for people who did nothing: they share the address of a proxy. Raise it by
one, then run the check again.

## The first account

An app with a sign-in page (`bunx x g sign-in --password`) starts with nobody in it. Write the
`first-user` seed from [Auth](Auth#create-the-first-user), push, then once, on the Shell page:

```sh
IFS= read -rs FIRST_USER_PASSWORD   # type the password, Enter: nothing is shown and no history keeps it
export FIRST_USER_PASSWORD
FIRST_USER_EMAIL=you@example.com bunx x db seed first-user
unset FIRST_USER_PASSWORD
```

## What still needs a real account

`As of 2027-01-01`. Nobody has clicked the button yet. A pull request that did flips this page to
**executed**.

| Question | What is known without one |
|---|---|
| does Render accept the file | it is valid against [the schema Render publishes](https://render.com/schema/render.yaml.json), read 2027-01-01. Yours: `curl -sO https://render.com/schema/render.yaml.json && bunx ajv-cli@5.0.0 validate --spec=draft2020 --strict=false -s render.yaml.json -d render.yaml` |
| does `APP_URL` resolve | a service may reference its own default variables, [`RENDER_EXTERNAL_HOSTNAME` is the documented example](https://render.com/docs/blueprint-spec.md#self-referencing-environment-variables) and `RENDER_EXTERNAL_URL` is not among the exceptions |
| is `3` the number of proxies | reported, not documented. The framework reads the third address from the right and gives each visitor their own allowance; that is run in CI with a chain of three |
| is the pre-deploy command run as written | it applies the migrations whether the platform replaces the image's start command or its entrypoint too; both are run in CI |
| does the Shell page open on this image | the image has `/bin/sh` and a shell user. Render's SSH also asks for a `~/.ssh` directory; if Shell does too, add `RUN mkdir -m 700 /home/bun/.ssh && chown 1000:1000 /home/bun/.ssh` above `USER` in `docker/Dockerfile` |
