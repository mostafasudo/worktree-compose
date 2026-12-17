# Changelog

All notable changes to worktree-compose (`wtc`) are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Gemini CLI extension.** `gemini extensions install https://github.com/mostafasudo/worktree-compose` adds the MCP server and the agent skill in one step.
- **One-step setup for VS Code and Codex.** The docs give a one-click VS Code install link, a `code --add-mcp` command and `codex mcp add wtc -- wtc mcp`.

### Fixed

- `wtc doctor` judges each worktree's stack the way `wtc list` does: a one-shot service that finished with exit code 0 (a migration) no longer makes it `partial`, and a stack started with `--service` is judged by the services it started.
- When the daemon does not answer, `wtc doctor` names the docker context and its address, and what to start, instead of always Docker Desktop. Docker Desktop (its Windows pipes too), Kiri, OrbStack, Colima, Rancher Desktop and Podman are told by their socket, so a `DOCKER_HOST` or `-H` pointing at one is named too. A context's name counts only when it has no address, or a local socket no engine is known by (a custom Kiri pipe, a moved `COLIMA_HOME`), never for a remote one; a Colima context whose socket belongs to another profile names none. Kiri's hint follows its socket: open it or `kiri start` on macOS and Windows, `sudo kiri host-access $USER` for the Linux service, Kiri on Windows from WSL. Any other engine is named by its context or address. A context that does not exist, or a `DOCKER_HOST` the docker CLI cannot use (a malformed address, missing TLS files), is reported as such.

## [2.0.1] - 2026-12-02

### Fixed

- The agent skill (`wtc skill`, `SKILL.md`) no longer says plain `docker compose` reaches a worktree's stack when the branch tracks `.env`. `wtc`'s values are then in `.env.local`, which compose does not read, so the skill points to `wtc compose`. The documentation says the same.

## [2.0.0] - 2026-12-02

`wtc` now starts complex projects without configuration, and a coding agent can run its whole loop through it. Several defaults changed, which makes this a major release: see [Upgrading from 1.x](#upgrading-from-1x).

### Added

- **Ports are kept, and never collide.** A stack's host ports are recorded with the worktree in `.git/wtc/state.json` and stay the same from then on. A new port starts from the formula and moves to the next free one when it is taken: by another worktree, by another repository's stack, or by anything listening on the host. Clustered default ports no longer need `portStride`, and changing it no longer moves existing stacks. When a port a stopped stack held has been taken meanwhile, `start` moves it and says so.
- **Fixed subnets are dropped at runtime.** A network with `ipam.config` (a pinned subnet) made every worktree stack fail with "Pool overlaps", since the main checkout's stack already has the subnet. The generated override resets it (and the services' `ipv4_address` / `ipv6_address` on it), so the engine picks a free one.
- **A worktree runs its own compose file.** The stack's ports and remapping are read from the worktree's compose file, so a branch can add a service, change a port or edit a Dockerfile and start it.
- **Untracked files the stack needs are copied.** Bind-mount sources, `env_file` entries and secret or config files that git does not track (local certificates, `config/local.env`) are copied from the main checkout where a worktree lacks them: never over an existing file, and never into a directory the worktree already has. So are the untracked files `.worktreeinclude` lists, and the untracked files of a directory git tracks only in part (a `certs/` with a tracked `.gitkeep`). A service's data (a database file or directory, a directory mounted at `/var/lib/…` or `…/data`) and a directory over 2000 files or 200 MB are not copied unasked (list them in `sync`). Copies use copy-on-write clones where the filesystem has them.
- **Env values follow the worktree's ports.** `localhost:<port>` (also `127.0.0.1`, `0.0.0.0`, `[::1]`, `host.docker.internal`, `*.localhost`) in a worktree's env files is pointed at the worktree's own port, so a `DATABASE_URL` or `BASE_URL` reaches this stack without an override. For a tracked env file the rewritten values go to its `.local` sibling, and those of the files development reads (`.env`, `.env.development`) to `.env.local` as well. `rewriteEnvPorts: false` turns it off.
- **Every port has a name.** A hardcoded port goes by `WTC_<SERVICE>_PORT` (`WTC_WEB_PORT`, `WTC_WEB_443_PORT`) in `envOverrides`, in the env file and in compose's environment. An override that names a port variable `wtc` does not have gets a warning instead of being written as it is.
- **Other untracked env files** next to the configured one (`.env.local`…) are copied into a worktree that has none.
- `wtc down [worktrees...]` removes one worktree's stack (`compose down -v`; `--keep-volumes` keeps the data) and leaves everyone else's alone. The worktree keeps its index and ports.
- `wtc exec <service> <command...>`, `wtc logs [services...]` and `wtc compose <args...>` run on a worktree's stack from any directory (`-w <worktree>` for another one). They reach the worktree's own containers, where a `docker exec web` copied from a project's scripts reaches the main checkout's.
- `wtc start --wait` returns once every service is running and healthy (or has finished with exit code 0), and fails with the services that are not, and their last log lines. `--wait-timeout <seconds>` (default 300). A `start` that fails says which services failed and shows their logs.
- `wtc start --service <name>` (repeatable) brings up only those services and what they depend on. The selection is remembered for the worktree; `--all-services` forgets it. The `services` config sets a default.
- `shared` config: services a worktree stack does not run. It reaches the main checkout's instance under the same name (`wtc` connects that container to the stack's networks before the stack starts). For heavy infrastructure such as search or queues.
- `seedVolumes` config and `wtc start --seed`: copy the main checkout stack's named volumes into a worktree stack the first time it starts, so it begins with the same database and caches. Only volumes the started services mount are copied, and only while every container writing to the source could be paused.
- `composeFile` config: a compose file that is not at the repository root, or several to merge. Without it, the single compose file in `docker/`, `.docker/`, `compose/`, `deploy/`, `infra/` or `.devcontainer/` is found by itself. The `.env` next to such a compose file gets the worktree's ports too.
- `ports` config: host ports for processes outside compose (`{ "PORT": 3000 }`), one value per worktree.
- `wtc list` shows each service's state, health, exit code and ports (`services` in `--json`), a `health` for the stack, `https` URLs for services that evidently speak TLS, and a detached worktree by its directory. A stack whose one-shot service finished cleanly is `up`, not `partial`; one that lacks the container of a service it should run is `partial` and `unhealthy`. `wtc list <worktrees...>` limits it. The table wraps to the terminal.
- `wtc doctor` reports pinned subnets, host networking, host directories every stack would share, host ports written into a service's `environment`, and the untracked files copied into worktrees.
- MCP: `wtc_down`, `wtc_exec` and `wtc_logs`; `services`, `allServices`, `wait`, `waitTimeoutSeconds`, `seed` and `all` on `wtc_start` / `wtc_restart`, which return the started stacks as JSON; `indices` on `wtc_list`; server instructions.

### Changed

- **Run inside a worktree, `start`, `stop` and `restart` act on that worktree** when none is named (and say so); `--all` reaches every worktree. From the main checkout they act on all, as before. The MCP tools follow the directory the server runs in.
- **`wtc` never changes a file the worktree's branch tracks.** Compose files and Dockerfiles are no longer copied over a worktree's tracked ones, and a tracked env file is left as it is: its values go to `<file>.local`, which services that read the tracked file through `env_file` read too. Nothing of `wtc`'s shows up in `git status`: env files it writes that git neither tracks nor ignores are listed in `.git/info/exclude`.
- `wtc clean` counts an uncommitted edit to an env file the branch tracks as work, and keeps the worktree: `wtc` no longer writes those files, so the edit is yours.
- `wtc promote` carries the branch's own changes to its compose files and tracked env files. Left out, as before, is what `wtc` put there: untracked env files and untracked copies of the compose files.
- `wtc_start` and `wtc_restart` (MCP) wait for the stack by default (`wait: false` to return after `compose up`).
- The registry is version 2. A `wtc` 1.x that shares the repository (a cached MCP server) refuses it with "upgrade wtc" rather than compute other ports for the same stacks.
- The cross-worktree port collision warning and the `portStride` recommendation are gone: ports no longer collide.
- `wtc doctor` no longer warns about a stopped stack's port being in use: the next start moves it.

### Fixed

- `wtc start` no longer loses uncommitted edits to a compose file or Dockerfile in a worktree by copying the main checkout's over them.
- The second worktree stack of a project with clustered default ports (`8080`, `8081`…) no longer fails with "port is already allocated".
- Two repositories no longer get the same ports for the same worktree index.

### Upgrading from 1.x

- **In a worktree, `start`, `stop` and `restart` without a selector mean that worktree.** Scripts that ran them from inside a worktree to reach all of them need `--all`. `wtc list` still shows every worktree.
- **Compose files and Dockerfiles are not copied over a worktree's tracked ones any more.** To give a worktree the main checkout's newer infrastructure, merge or rebase the branch. Uncommitted or untracked files are still copied where the worktree has none, and `sync` entries as before.
- **A tracked env file is not written to.** With a tracked `envFile` (say `.env.development`), `wtc` writes `.env.development.local`; make sure the app reads it, or point `envFile` at an untracked file it does read (such as `.env.local`). With a tracked root `.env`, a plain `docker compose` in the worktree does not see the project name: use `wtc compose`, `wtc exec` and `wtc logs`.
- **A worktree whose tracked env or compose file still carries changes from 1.x** keeps them until you discard them (`git checkout -- <file>`). Until then `clean` keeps that worktree (the change counts as uncommitted work), `promote` leaves the env files 1.x wrote alone, and a compose file 1.x copied over a tracked one promotes like any other change, so discard it first.
- Existing stacks keep their ports: they are recorded at the next `start` as they are.
- `localhost:<port>` env values now follow the worktree. Remove `envOverrides` that only did that, or keep them: an override still wins.

## [1.1.2] - 2026-12-02

No change to `wtc` itself: this release brings the shorter README to npm.

### Changed

- The README is short now: what `wtc` does, install, a quick start, the commands and the MCP server. The full documentation moved, unchanged, to [`docs/README.md`](https://github.com/mostafasudo/worktree-compose/blob/main/docs/README.md).

## [1.1.1] - 2026-12-02

No change to `wtc` itself: this release lists the MCP server in MCP directories.

### Added

- The MCP server is published to the official [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.mostafasudo/worktree-compose` (`mcpName` in `package.json`, described by `server.json`). Each GitHub release now publishes it there after npm, through GitHub OIDC.
- `glama.json` names the maintainer for the server's [Glama](https://glama.ai/mcp/servers) listing.

## [1.1.0] - 2026-11-20

Hardcoded host ports and `container_name` no longer have to be edited out of the compose file: `wtc` remaps them for each worktree stack at runtime. Thanks to [@cokeeffe](https://github.com/cokeeffe) for the idea ([#12](https://github.com/mostafasudo/worktree-compose/issues/12)).

### Added

- Runtime remapping of hardcoded host ports (`"8080:80"`) and fixed `container_name`s. Each worktree stack gets a generated compose override in `.git/wtc/compose/<project>.yaml` (`ports: !override` with the worktree's ports, `container_name: !reset null` with the old name kept as a network alias inside the stack), passed through `COMPOSE_FILE` to every compose call on the stack and written into the worktree's root env file, so a plain `docker compose` run from the worktree's root uses it too. The compose file is never edited. Needs Docker Compose 2.24.4 or newer: `wtc` checks the engine (`compose config` on a throwaway file) and otherwise warns as before. Left alone: what the worktree's own `compose.override.yaml` sets for a service, the ports of services that use `extends` or come from an `include:`d file with port variables, host port ranges, ports too high to move or whose new port the stack already publishes, a `container_name` another service joins by name (`network_mode: container:<name>`), and everything when you set `COMPOSE_FILE` (or a different `COMPOSE_PATH_SEPARATOR`) yourself.
- Remapped ports show up in `wtc start`, `wtc list` (and `--json`, MCP `wtc_list`) as `<service>:<default port>`, e.g. `web:8080=28081`; they count in cross-worktree collision checks and `portStride` recommendations, and `wtc doctor` checks whether they are already taken. `wtc doctor` lists what is remapped, or why it can't be.

### Changed

- With an engine that can't remap, `wtc start` and `wtc doctor` add a warning that says why (e.g. Compose older than 2.24.4), which `wtc list` counts among the isolation warnings.
- Raw port warnings suggest a different variable for each port of a service (`WEB_PORT`, `WEB_443_PORT`) instead of the same one, and host port ranges get a warning of their own (they are never remapped). Host port `0` (any free port) is no longer warned about.
- `wtc start` prints a worktree's ports after syncing its files, since the worktree's own compose override may be one of them.

### Fixed

- A `${VAR:-port}` mapping repeated with the same default (e.g. for tcp and udp) gets one port instead of failing with "Port collision".
- Compose files are read the way compose reads them: YAML merge keys (`<<: *anchor`) are resolved, `ports: !reset` clears the list, and `!override` / `!reset` in a later file of an `include:` path list replace the earlier file's `ports` or `container_name` instead of adding to them.
- A host port written as an incomplete range (`"8000-${PORT_END:-8010}:80"`) is no longer read as port 8000.

## [1.0.0] - 2026-10-24

The first stable release: worktree stacks keep a stable identity, cleanup no longer touches what it doesn't own, every command runs without a shell, and Podman is supported.

Thanks to [@DarellYuhu](https://github.com/DarellYuhu) for monorepo env targeting ([#10](https://github.com/mostafasudo/worktree-compose/pull/10)), to [@KennyCandra](https://github.com/KennyCandra) for the original `COMPOSE_PROJECT_NAME` proposal ([#3](https://github.com/mostafasudo/worktree-compose/pull/3)), to [@kevmtt](https://github.com/kevmtt) for reporting [#7](https://github.com/mostafasudo/worktree-compose/issues/7), and to [@geniuskamo](https://github.com/geniuskamo) for reporting [#9](https://github.com/mostafasudo/worktree-compose/issues/9).

### Upgrading from 0.2

- **Node.js 20 or newer** is required (was 18).
- **Install globally and type `wtc`.** An unrelated npm package is named `wtc`, so `npx wtc` without a global install runs that package. Use `npm install -g worktree-compose`, or `npx worktree-compose <command>` for a one-off. Update MCP configs to `{"command": "wtc", "args": ["mcp"]}` (or `{"command": "npx", "args": ["-y", "worktree-compose", "mcp"]}`).
- **Indices are stable.** On the first run, existing worktrees get the same positional indices 0.2 used, and a worktree whose 0.2 stack is running adopts that stack's index and project, so running stacks are picked up, not duplicated. After that an index never changes: removing a worktree no longer renumbers the ones after it, and a new worktree takes the lowest free index. Identities are stored in `.git/wtc/state.json`.
- **Deleted worktrees become orphans.** A worktree removed with `git worktree remove` or `rm -rf` shows in `wtc list` as `(removed)`, and its index stays reserved until `wtc prune` (or `wtc clean`) tears its stack down.
- **`wtc stop` keeps containers.** It runs `compose stop` instead of `compose down`: containers and all volumes are kept, `wtc start` resumes them, and `wtc list` shows them as `exited`. `restart` is now `compose stop` followed by `start` with `--remove-orphans`.
- **`wtc clean` keeps worktrees that hold work.** Worktrees with uncommitted changes (other than files wtc wrote), commits on a detached HEAD that nothing else reaches, unpushed submodule commits, or a lock are kept unless you pass `--force`; the main checkout and the current worktree are never removed. Kept worktrees' stacks are still torn down with `down -v` (their volumes are deleted).
- **`wtc clean` only removes stacks it owns.** It no longer removes every container named `*-wt-*`; leftovers are swept only for stacks this checkout owns, one at a time. Same-named stacks of other checkouts are listed, never removed. Stale 0.2 leftovers whose worktree directory is gone: `wtc clean --sweep` (stacks that still have containers; leftover volumes with no container — e.g. after 0.2's `wtc stop`, which kept named volumes — are listed for you to remove with `docker volume rm`).
- **Env keys are rewritten in place.** A key that already exists in the env file (e.g. `POSTGRES_PORT`) is rewritten where it is instead of being repeated in the wtc block, and the root env file now gets `COMPOSE_PROJECT_NAME`. `${VAR}` placeholders in overrides are replaced everywhere in a value, not just the first time.
- **`wtc promote` is stricter.** It aborts when the target branch committed changes to the same files since the worktree branched (promoting would revert them; `--force` overrides), and untracked files in the target now count as conflicts.
- **MCP `wtc_list` output.** `content[0]` is still a pure JSON array (the same as `wtc list --json`); rows gain `running`, `total`, `url`, `orphan`, and `unavailable`, `status` can be `up`, `partial`, `exited`, `down`, or `?`, orphan rows are included, and warnings come as separate content items.
- **MCP selectors.** `indices` and `wtc_promote`'s `index` accept strings (branch, directory name, path, `.`) as well as numbers.
- **Exit codes.** `stop`, `clean`, and `prune` exit 1 when a stack or removal fails; MCP tools return `isError: true`.
- **Agent skill.** Install it with `wtc skill --install` instead of symlinking `SKILL.md`.

### Added

- Stable worktree identity: each worktree's index and compose project are recorded at first sight in `.git/wtc/state.json` (locked, atomic writes) and survive branch renames and `git worktree move` (an id is kept in the worktree's git admin dir). 0.2 stacks are adopted by position or by the directory compose ran in ([#9](https://github.com/mostafasudo/worktree-compose/issues/9)).
- Orphan tracking: `(removed)` rows in `wtc list`, reserved indices, and `wtc prune [--dry-run]` / MCP `wtc_prune` to tear orphaned stacks down. A worktree git still lists is never an orphan: a locked worktree whose directory is missing (an unmounted drive) keeps its index, record, and stack, shown as `(locked, missing on disk)`.
- Worktree selectors for `start`, `stop`, `restart`, `promote`, and the MCP tools: index, branch, directory name, path, or `.` (the worktree you are in), with ambiguity errors.
- `COMPOSE_PROJECT_NAME` written into each worktree's root env file, so plain `docker compose` in the worktree (with the default `.env`) reaches the same stack; `${COMPOSE_PROJECT_NAME}` interpolation in `envOverrides` and `workspaceEnvOverrides` ([#2](https://github.com/mostafasudo/worktree-compose/issues/2); original proposal by @KennyCandra in [#3](https://github.com/mostafasudo/worktree-compose/pull/3)).
- Podman support and compose engine detection: `docker compose` → `podman compose` → `docker-compose` → `podman-compose`, preferring an engine whose daemon answers. Override with the `WTC_COMPOSE_COMMAND` environment variable or the `composeCommand` config key. OrbStack and Colima work through the `docker` CLI; global flags such as `--context` are honored by status checks and cleanup too ([#1](https://github.com/mostafasudo/worktree-compose/issues/1)).
- Monorepo env targeting: `envFile` / `--env`, `workspaces` / `--workspace`, and `workspaceEnvOverrides`; allocated ports exported into the compose process environment; existing env keys rewritten in place. By @DarellYuhu in [#10](https://github.com/mostafasudo/worktree-compose/pull/10).
- `wtc doctor [--json]` and MCP `wtc_doctor`: git, repository layout, compose file, config, engine and daemon, port isolation, isolation-breaking settings, collisions, missing worktrees, orphans, and allocated ports already in use.
- Isolation warnings for `container_name`, and for volumes and networks with a fixed `name:` or `external: true`.
- `wtc list --json`, with `running`/`total` counts and `partial` and `exited` states.
- `wtc start` / `wtc restart` `--no-build` (MCP `build: false`).
- `wtc clean --dry-run`, `--force`, `--keep-worktrees`, and `--sweep` (MCP `dryRun`, `force`, `keepWorktrees`, `sweep`).
- `wtc promote --force` (MCP `force`).
- `wtc skill [--install] [--dir <path>]`; `SKILL.md` now ships in the package.
- `wtc.schema.json` for `.wtcrc.json` editor completion: `"$schema": "https://unpkg.com/worktree-compose/wtc.schema.json"`.
- MCP: tool annotations (read-only/destructive; `wtc_list` and `wtc_doctor` never write anything), progress notifications, cancellation that stops the running compose command (a request cancelled while it waits its turn never runs), serialized stack-changing tools, and `isError` results with compose's error output.
- Support for bare repositories with worktrees, submodules, and `--separate-git-dir` checkouts. The main checkout is remembered where git can't always name it (a bare repo's default-branch worktree mid-rebase, a `--separate-git-dir` repo seen from a linked worktree); when it is unknown, `start`, `restart`, and `clean` refuse instead of guessing.
- CI on Node.js 20, 22, and 24; releases are published from GitHub Actions with npm trusted publishing.

### Changed

- Every command resolves the main checkout, even when run from a linked worktree (where agents and MCP servers usually run): the repo name, and therefore every project name, stays the same, and compose, config, and env files are always read from main.
- `wtc stop` runs `compose stop` (containers and volumes are kept); `wtc restart` runs `compose stop`, then start with `up -d --remove-orphans`, and checks env options and selectors before stopping anything.
- `wtc clean` tears stacks down with `down -v --remove-orphans` (anonymous volumes included), removes only worktrees without work of their own unless `--force`, sweeps only resources of stacks it owns, one at a time, and keeps the records (and indices) of worktrees that remain.
- `wtc promote` takes a selector, reads changes with `-z` and `--no-renames` (a rename deletes the old path in the target), and checks every path before writing anything.
- MCP tools use `registerTool`; `wtc_list` returns full rows; tool handlers never throw.
- Port collision warnings consider the indices actually in use (live worktrees and orphans).
- Errors name the failing command and include the tail of its error output.
- `stop`, `clean`, and `prune` exit 1 when something failed; MCP tools return `isError: true`.
- Node.js 20 or newer is required (`commander` 14 needs it).
- Docs use `wtc` (global install) instead of `npx wtc`; the homepage is now https://www.worktree-compose.com.

### Fixed

- Removing a worktree renumbered every worktree after it: their stacks were orphaned and `start` created new stacks on new ports ([#9](https://github.com/mostafasudo/worktree-compose/issues/9)).
- `wtc clean`'s unanchored `-wt-` filter matched other repositories' containers, and one failed removal discarded a whole batch ([#9](https://github.com/mostafasudo/worktree-compose/issues/9)).
- `wtc clean` force-removed worktrees with uncommitted work.
- Running `wtc` from a linked worktree used that worktree's directory name as the repo name and synced files from it.
- `wtc mcp` could write log lines to stdout, corrupting the JSON-RPC stream (e.g. from `wtc_clean`).
- Stack status comes from container labels (one `ps -a` call, Docker and Podman output formats) instead of being guessed from the length of `compose ps` output; one-off `compose run` containers don't make a healthy stack look `partial`.
- Worktrees deleted from disk counted as live, and `start` recreated their directories to run compose in.
- `promote` with non-ASCII file names, with renames (the old path is now deleted in the target), and with untracked files in the target (now a conflict instead of being overwritten).
- `envOverrides` replaced only the first `${VAR}` in a value ([#10](https://github.com/mostafasudo/worktree-compose/pull/10)).
- Dockerfile sync with absolute `dockerfile` paths, remote build contexts (`https://…`, `git@…`), and `dockerfile_inline`.

### Security

- No shell anywhere: every git, docker, and compose call passes an argument array, so paths, branch names, and config values can't inject commands ([#7](https://github.com/mostafasudo/worktree-compose/issues/7), reported by @kevmtt).
- Path containment: `sync` entries and Dockerfile paths must stay inside the repository; symlinks under synced paths are recreated as symlinks instead of followed; sync, env injection, and promote never write through a symlink found at the destination; and promote rejects paths that pass through a symlinked directory on either side ([#7](https://github.com/mostafasudo/worktree-compose/issues/7)).
- `composeCommand` in repository config may only be one of `docker compose`, `podman compose`, `docker-compose`, or `podman-compose`, so a cloned repository can't make `wtc` (including the read-only `wtc doctor`) run an arbitrary program. Custom commands go in `WTC_COMPOSE_COMMAND`.
- `wtc clean` decides ownership from compose labels, not names, so it never removes containers, networks, or volumes of another checkout that happens to share the directory name.

## [0.2.0] - 2026-06-26

### Added

- Support for the compose `include:` directive: services in included files get port isolation, and included files are synced into worktrees. By @wms in [#5](https://github.com/mostafasudo/worktree-compose/pull/5).
- `portStride` config with cross-worktree port collision detection and a recommended stride. By @wms in [#6](https://github.com/mostafasudo/worktree-compose/pull/6).

### Fixed

- MCP `wtc_list` always reported status `"up"`. By @samjbobb in [#4](https://github.com/mostafasudo/worktree-compose/pull/4).

## [0.1.4] - 2026-02-23

### Changed

- README: install command and the embedded explainer video.

## [0.1.3] - 2026-02-23

### Added

- MIT license.

### Changed

- README: clarified `sync` for gitignored and generated files; added the explainer video.

## [0.1.2] - 2026-02-23

### Changed

- README restructured (install and usage first, `wtc list` output, npm badge); the npm package links to the GitHub repository.

## [0.1.0] - 2026-02-23

### Added

- Initial release: `wtc start`, `stop`, `restart`, `list`, `promote`, `clean`, and `mcp`; per-worktree port allocation from `${VAR:-default}` host ports; env file injection; infra file sync; `.wtcrc.json` config.

[2.0.1]: https://github.com/mostafasudo/worktree-compose/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/mostafasudo/worktree-compose/compare/v1.1.2...v2.0.0
[1.1.2]: https://github.com/mostafasudo/worktree-compose/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/mostafasudo/worktree-compose/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/mostafasudo/worktree-compose/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/mostafasudo/worktree-compose/compare/v0.2.0...v1.0.0
[0.2.0]: https://github.com/mostafasudo/worktree-compose/compare/v0.1.4...v0.2.0
[0.1.4]: https://github.com/mostafasudo/worktree-compose/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/mostafasudo/worktree-compose/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/mostafasudo/worktree-compose/compare/7a4ab6f...v0.1.2
[0.1.0]: https://github.com/mostafasudo/worktree-compose/commit/7a4ab6f
