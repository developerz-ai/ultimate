### Added

- `@ultimat3/auth`: an API key can carry a `name` (`x token create --name`), and `listOrgApiKeys(auth, orgId)` pages an org's keys newest first, revoked and expired ones marked. A custom auth adapter answers it once it has `listApiKeysByOrg`; without that method the call is refused by name.
