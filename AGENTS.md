# GroveIndex

Search any media library by words or by example, for people and agents, on the user's machine by default. A TypeScript package with a CLI (`gidx`), an HTTP server and an MCP server. User docs: [README.md](README.md) and [docs/](docs/README.md). The skill that teaches an agent to use it: [skills/groveindex/SKILL.md](skills/groveindex/SKILL.md).

## Commands

- `corepack pnpm install --frozen-lockfile`
- `corepack pnpm check`: Biome lint and format check, then `tsc --noEmit`. It leaves the pages of `docs/` as written, since Biome pads tables: write a row there as `| a | b |`, unpadded, so that a new row changes no other.
- `corepack pnpm test`: unit tests. `corepack pnpm test --integration` runs integration tests and `corepack pnpm test --all` runs both suites. The tests that need a bucket are skipped unless `GROVEINDEX_TEST_BUCKET`, `GROVEINDEX_TEST_ENDPOINT`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` name a real one; `corepack pnpm test --all --bucket` runs only the files that hold them.
- `node --test test/<suite>/<name>.test.ts`: one test file.
- `corepack pnpm build`: compiles `src/` and the Cloudflare entry to `dist/`. For `pnpm pack`, `prepack` runs the build steps and then `scripts/stage-package.ts` stages the package with `skills/` and bundled LanceDB in `node_modules/.groveindex-pack`.
- `node src/cli.ts <command>`: the CLI from source. `--embedder scripted` runs it offline, with no model.

## Rules

- GroveIndex serves any app. Code, tests and docs never name a consumer.
- GroveConvert reads files; GroveIndex does not. A file GroveConvert refuses is reported as unsupported, never read another way here. A gap is fixed in GroveConvert.
- Its vocabulary is documents, fields, collections, embedders and stores, with no domain words.
- Every issue goes through `pendulum file-issue` with a native type, one priority label and `--labels pendulum:objective,pendulum:draft`; only a very small fix goes without those two. Whoever files one starts it with `pendulum start` in the same turn, or says in its first line what it waits for. Objectives run in the local loop, `pendulum serve`, and carry `pendulum:local`. Every pull request closes an issue (`Fixes #N`).
- Nothing under `bench/` runs in a stage of the local loop, whose machine is shared. A bench runs on GitHub by its workflow, and an acceptance entry that needs one names that workflow as its proof.
- Docs state what holds now. `test/integration/skills.test.ts` runs the skill's examples, and `test/integration/mcp-docs.test.ts` and `test/unit/cli-docs.test.ts` hold `docs/mcp.md` and `docs/cli.md` to the code. `corepack pnpm reference` writes `docs/reference.md` in the pull request that sets a release's version; no other one changes that page.
- A change adds no entry to a file that unrelated changes also add to when the item can carry it itself. A list that must exist is sorted and checked against what it lists.
