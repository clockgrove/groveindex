# GroveIndex

Local-first search for any media library, by words or by example, for people and agents.

## Commands

- `corepack pnpm install --frozen-lockfile`
- `corepack pnpm check`: Biome lint and format check, then `tsc --noEmit`.
- `corepack pnpm test`: the Node test runner over `test/**/*.test.ts`.
- `corepack pnpm build`: compiles `src/` to `dist/`, the JavaScript `pnpm pack` publishes; `prepack` runs the same `tsc` command.

## Rules

- GroveIndex serves any app. Code and tests never name a consumer; docs may name Assetgrove as a reference consumer.
- Its vocabulary is documents, fields, collections, embedders and stores, with no domain words.
- Every issue goes through `pendulum file-issue` with a native type and one priority label; every pull request closes one (`Fixes #N`).
- Docs state what holds now.
