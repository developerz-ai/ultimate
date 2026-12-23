### Highlights

- Live updates over NATS: in an app whose tenant column is free text and whose tenant ids come from somebody the app does not trust, one tenant could interrupt or alter the live updates of others. Upgrade; no code change needed. Tenant columns declared `uuid()`, which `x g entity` writes, are not affected.
