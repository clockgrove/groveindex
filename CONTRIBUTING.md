# Contributing to GroveIndex

Issues and pull requests are welcome, and so are private security reports ([SECURITY.md](SECURITY.md)). For a larger change, open an issue first, so the approach is agreed before you write it.

GroveIndex is licensed under the [MIT License](LICENSE). Contributions are accepted under the MIT License: by opening a pull request you agree that your contribution is licensed under it, and you confirm that you have the right to license it so.

Read [AGENTS.md](AGENTS.md) for the repository rules; they apply to human and agent contributors alike.

## Work from a clone

Node 26 or later runs the TypeScript sources directly, with no build:

```sh
git clone https://github.com/clockgrove/groveindex
cd groveindex
corepack pnpm install --frozen-lockfile
node src/cli.ts --help                      # the command line from source
node src/cli.ts index --embedder scripted   # offline, with no model
corepack pnpm check                         # lint, format and types
corepack pnpm test                          # unit tests
corepack pnpm test --integration            # integration tests
corepack pnpm test --all                    # both suites
```

Put a file in `test/integration/` if any case starts a server, runs `gidx` in a child process,
kills or restarts a process, installs the packed package or indexes thousands of documents.
Put other tests in `test/unit/`. Run one file with `corepack pnpm test test/unit/cli-docs.test.ts`.

Pull requests and merge groups run units and changed integration files. Tests that need a
real bucket use the full scheduled, manual and release runs.

## Issues

Search the existing issues first. Each issue has a native type (`Feature`, `Task` or `Bug`) and exactly one priority label: `P0`, `P1` or `P2`.

## Pull requests

- Reference the issue the pull request resolves, for example `Fixes #123`, and keep it to that one outcome.
- Report the commands you ran and their results.
- Never include credentials, secrets, personal data or private source in an issue, a pull request or a commit.

## Releases

Versions follow [semantic versioning](docs/concepts.md#versions). To release, bump the version in `package.json` and run `corepack pnpm reference` in one pull request, then push the tag `v<version>` on the commit it lands as. CI checks there that `docs/reference.md` has every export as it is declared, and so does the Release workflow. The Release workflow packs one tarball, attests it, verifies it on Linux, macOS and Windows, scans the server image built from it, and publishes it only after the owner approves in the `npm-release` environment, through npm trusted publishing (no npm token). Then it pushes the server images and attests their build and their contents. A manual run of the workflow packs, attests, verifies and scans without publishing.

A high or critical vulnerability in the server image stops the release. One without a fixed version can be accepted, with a reason, in `deploy/image/accepted-findings.json`; do not write there how it could be reached. The Image scan workflow looks for one in the published images every day, and opens an issue when they have one. If a fix is out, it builds the image again and says in the issue whether a patch release is all it takes, or which pinned version must change first. It publishes nothing.

## Security

Report a suspected vulnerability privately, as [SECURITY.md](SECURITY.md) describes, never in a public issue or pull request.
