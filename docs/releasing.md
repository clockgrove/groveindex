# Releasing

`groveindex` and `@clockgrove/groveindex-store` release together at one version.

1. Set the same `version` in `package.json` and `packages/groveindex-store/package.json`. The root depends on the store as `workspace:*`, which pnpm publishes as that exact version.
2. Run the Release suite workflow.
3. Run `pnpm release --dry-run`, then `pnpm release`.

`pnpm release` checks that the versions match, that the root depends on the store with `workspace:*`, and that neither package is private. It then publishes `@clockgrove/groveindex-store` first and `groveindex` second, so the dependency of `groveindex` is on the registry when it lands. It stops at the first failure. Each `pnpm publish` runs the package's `prepack` build.
