### Added

- `@ultimat3/cli`: `x deploy verify --manifests` judges only the app's containers and lists the rest under `data.otherImages`, and warns on a hand-written worker preStop (`X_DEPLOY_PRESTOP_INLINE`).
- `@ultimat3/cli`: the kustomize tree and the Helm chart fence the migrate Job with a NetworkPolicy. An existing chart copies `templates/migrate-networkpolicy.yaml` from a fresh scaffold.
