### Deprecated

- `@ultimat3/schema`: `t.email` taking one inbox written many ways, such as `x<me@a.com>`, `(x)me@a.com` or `"me"@a.com`. All are mailed to `me@a.com`, so one person can hold any number of accounts. Nothing changes in 33.x, where an address already stored has to stay readable. 34.0.0 refuses them. Until then give the forms where an address is typed the pattern in the package's README, [Refused at the boundary](https://github.com/developerz-ai/ultimate/blob/main/packages/schema/README.md).
