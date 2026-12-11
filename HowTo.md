# HowTo: use this branch's CodeGraph instead of the released one

For local development only. This points the `codegraph` command (and so the MCP server that Claude
Code starts with `codegraph serve --mcp`) at the build in this repository.

## Requirements

- Node.js 22.12 or newer (`node -v`)
- This repository checked out on `feat/constraint-graph` (or a branch with it merged)

## Switch to this build, in one command

```bash
make          # build, link onto PATH, check PATH, restart the daemon
```

`make help` lists the steps (`build`, `link`, `path-check`, `daemon-stop`, `daemon-start`, `status`,
`unlink`). The daemon is started for `PROJECT` (default: this repository, which must already have a
`.codegraph`): `make PROJECT=/path/to/project`. `daemon-stop` stops every running CodeGraph daemon,
including the one a running Claude Code session is using; restart that session afterwards.
`make unlink` goes back to the released install.

Processes that were already running keep the build they started with. `make stop` ends them (the daemons
and every `codegraph serve --mcp` of yours; `make mcp-stop DRY=1` only lists the latter). Claude Code
sessions that used them lose the connection: restart the session, or reconnect with `/mcp` (not tested).

### Reconnect CodeGraph in Claude Code after `make`

`make` stops the old daemon and MCP processes, so a running Claude Code session shows `codegraph` as
disconnected. To pick up the new build without restarting the session:

1. Run `make` (or `make stop && make`) in a terminal and wait for it to finish.
2. In Claude Code, type `/mcp`.
3. Select `codegraph` and choose **Reconnect**. It starts a fresh `codegraph serve --mcp`, now the new build.
4. Check that the status is `connected`. If it is not, run `make status`, then reconnect again.

Reconnect only after `make` has finished: a server started earlier keeps the old build.

The same steps by hand:

```bash
cd path/to/codegraph   # this repository

# 1. Build
npm ci
npm run build

# 2. Put it first on PATH, in place of the released binary (~/.local/bin comes before /opt/homebrew/bin)
ln -sf "$PWD/dist/bin/codegraph.js" ~/.local/bin/codegraph

# 3. Stop the running background daemon so the next session starts the new one
codegraph daemon          # pick the running daemon and press enter

# 4. Check
which codegraph           # ~/.local/bin/codegraph
codegraph version
```

Then restart Claude Code. Its MCP entry already runs `codegraph serve --mcp`, so nothing else changes.

## Use it in a project

Re-index each project once. The index format changed (schema v18), and the new rules (constraints)
are only read when a file is indexed:

```bash
cd <your project>
codegraph index
```

An existing index is upgraded when it is opened, but `codegraph sync` only reads files that changed, so an
index built by an older CodeGraph holds no rules for the files it already had. Run `codegraph index` (a full
rebuild) for every project. If you skip it, the constraint section says the index predates the rules.
Rules are read for TypeScript/JS, Kotlin (Bean Validation, `require`, Valiktor), `.sql` and jOOQ files.

Ask for them through the MCP tools:

- `codegraph_explore` with `includeConstraints: true` appends the rules of the files it shows.
- `codegraph_explore` with `summaryOnly: true` returns the rules without source.
- `codegraph_impact` with `includeConstraints: true` (or `summaryOnly: true`) does the same for a change's blast radius.

Both are off by default, so ordinary answers are unchanged.

## After you change or pull code here

```bash
npm run build
```

That is all: the link points at `dist/`. Restart Claude Code (or stop the daemon with `codegraph daemon`)
to load the new build.

## Faster indexing (optional, needs Rust)

Without the native kernel, indexing uses the slower wasm extractor and gives the same results.
To build the kernel:

```bash
scripts/build-kernel.sh   # about 1.5 minutes; needs rustc/cargo (brew install rust)
```

It writes `codegraph-kernel/prebuilds/darwin-arm64/`, which is not committed. The released kernels
under `~/.codegraph` are older and are ignored by this build.

## Go back to the released CodeGraph

```bash
ln -sf ~/.codegraph/versions/v1.6.7/bin/codegraph ~/.local/bin/codegraph
codegraph daemon          # stop the running daemon
```

An index this build has upgraded may not open with the older release (not tested); if so, run
`codegraph index` in that project to rebuild it.

## Things to know

- Avoid `codegraph upgrade` while this build is linked: it updates the released install, and what it does to a linked build was not tested.
- A new `git pull` or branch switch needs `npm run build` again, or the binary is stale.
- The link is global for your user: every project's `codegraph` now runs this branch.
