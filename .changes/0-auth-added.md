### Added

- `@ultimat3/auth`: an API key carries a `name`, and `listOrgApiKeys(auth, orgId)` lists an org's keys. A custom auth adapter answers it once it has `listApiKeysByOrg`; without that method the call is refused by name.
