# worktree-compose documentation

The full reference for `wtc`: every command, how ports, env files and runtime remapping work, configuration, engines, the MCP server and troubleshooting. The short version is the [README](https://github.com/mostafasudo/worktree-compose#readme).

```bash
npm install -g worktree-compose
```

```
wtc list

┌───────┬──────────────┬────────┬────────────────────────┬────────────────────────────────────────────────────────────┐
│ Index │ Branch       │ Status │ URL                    │ Ports                                                      │
├───────┼──────────────┼────────┼────────────────────────┼────────────────────────────────────────────────────────────┤
│ -     │ main         │ -      │ -                      │ postgres:5434 backend:8000 frontend:5173                   │
├───────┼──────────────┼────────┼────────────────────────┼────────────────────────────────────────────────────────────┤
│ 1     │ feature-auth │ up     │ http://localhost:25174 │ POSTGRES_PORT=25435 BACKEND_PORT=28001 FRONTEND_PORT=25174 │
├───────┼──────────────┼────────┼────────────────────────┼────────────────────────────────────────────────────────────┤
│ 2     │ fix-billing  │ exited │ http://localhost:25175 │ POSTGRES_PORT=25436 BACKEND_PORT=28002 FRONTEND_PORT=25175 │
└───────┴──────────────┴────────┴────────────────────────┴────────────────────────────────────────────────────────────┘
```

> **Type `wtc`, not `npx wtc`.** An unrelated npm package is named `wtc`, so without the global install `npx wtc` downloads and runs that package instead. For a one-off run without installing, use `npx worktree-compose <command>` (for example `npx worktree-compose list`).

## Contents

- [Why wtc?](#why-wtc)
- [How is this different from `docker compose -p`?](#how-is-this-different-from-docker-compose--p)
- [Quick Start](#quick-start)
- [Usage](#usage)
- [Selecting worktrees](#selecting-worktrees)
- [Preparing your compose file](#preparing-your-compose-file)
- [Heavy stacks](#heavy-stacks) — [a part of the stack](#a-part-of-the-stack), [shared services](#shared-services), [seeded volumes](#seeded-volumes)
- [Monorepos & custom env files](#monorepos--custom-env-files)
- [How It Works](#how-it-works) — [stable identity](#stable-worktree-identity), [ports](#port-allocation), [project names](#container-isolation-and-compose_project_name), [runtime remapping](#runtime-remapping), [file sync](#file-sync), [env files](#env-files)
- [Commands](#commands) — [what each one does to your data](#what-each-command-does-to-your-data)
- [Configuration (Optional)](#configuration-optional)
- [Docker, Podman, OrbStack, Colima, Kiri](#docker-podman-orbstack-colima-kiri)
- [MCP Server](#mcp-server)
- [Agent Skill](#agent-skill)
- [Full Example](#full-example)
- [Upgrading](#upgrading)
- [Requirements](#requirements)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)
- [License](#license)

## Why wtc?

Give each developer or AI agent on a repo its own [git worktree](https://git-scm.com/docs/git-worktree), and they still share one dev database: a migration on one branch leaves the others on a schema their code doesn't know. Run a second Docker Compose stack to avoid that, and it fights the first one over host ports and container names.

`wtc` reads your existing compose file and turns every worktree into a fully isolated, side-by-side environment with its own database, containers, networks, volumes and host ports, and **zero configuration**.

- ⚡ **Zero config** — reads your existing compose file as it is: hardcoded host ports, `container_name` and fixed subnets are remapped at runtime, never edited
- 🗄️ **A database per worktree** — when it runs in your compose file, migrations and test data on one branch don't touch the others; it starts empty, or from [a copy of main's](#seeded-volumes)
- 🔌 **Ports that never collide** — each stack gets free host ports and keeps them across restarts
- 📦 **Full isolation** — separate containers, networks, and volumes for each stack
- 🧾 **Nothing in `git status`** — `wtc` never changes a file your branch tracks
- 🔐 **The files git cannot bring** — untracked env files and bind-mounted certificates are copied into each worktree
- 📌 **Stable identity** — a worktree keeps its index, ports, and project name; removing one never renumbers the others
- 🪶 **Heavy stacks** — start a part of the stack, share heavy services with the main checkout, seed volumes from it
- 🔄 **One-command promote** — pull a worktree's changes back into your branch
- 🐳 **Docker or Podman** — Docker Compose v2, Podman, OrbStack, Colima, Kiri
- 🩺 **`wtc doctor`** — finds what would break isolation before it bites
- 🤖 **Built-in MCP server + agent skill** — a coding agent starts its stack, waits until it is healthy, runs commands in it and reads its logs

<table>
<tr><th>Without <code>wtc</code></th><th>With <code>wtc</code></th></tr>
<tr><td>

```bash
git worktree add ../app-feat feat
# hand-pick non-colliding host ports
# edit ../app-feat/.env per service
# copy compose file + Dockerfiles over
docker compose -p app-feat up -d --build
# ...remember to tear it all down later
```

</td><td>

```bash
git worktree add ../app-feat feat
wtc start

# ...and when you're done:
wtc clean
```

</td></tr>
</table>

## How is this different from `docker compose -p`?

`docker compose -p` only namespaces the project. You'd still hand-pick free host ports, hand-edit each worktree's `.env`, copy infra files in, remember which project belongs to which worktree, and tear everything down yourself. `wtc` builds on that same project-name isolation and automates the rest: collision-free **port allocation** (hardcoded host ports included), a **stable index and project name** per worktree, per-worktree **env file injection** (including `COMPOSE_PROJECT_NAME`, so plain `docker compose` in the worktree hits the right stack), infra-file **sync**, one-command **`promote`**, safe **cleanup**, and a built-in **MCP server** so AI agents can drive it all themselves.

## Quick Start

```bash
# 1. Install once, globally
npm install -g worktree-compose

# 2. Create a worktree for some parallel work
git worktree add -b feature ../myapp-feature

# 3. Boot an isolated stack for it, and wait until it is healthy
cd ../myapp-feature
wtc start --wait

# 4. See every stack, its status, URL, and ports
wtc list

# 5. Run something in it
wtc exec web sh

# 6. Something off? Ask the doctor
wtc doctor
```

`wtc` works from the main checkout or from any worktree. Config and untracked files come from the main checkout; each worktree runs its own branch's compose file.

## Usage

```bash
wtc start                     # in a worktree: its stack. From the main checkout: every worktree's
wtc start 1 fix-billing       # by index, branch, directory name, or path
wtc start --all               # every worktree, from anywhere
wtc start --wait              # return when every service is healthy, or fail with the reason
wtc start --service web       # only web and what it depends on
wtc start --no-build          # skip the image rebuild
wtc start --env .env.development --workspace server   # monorepo env files

wtc list                      # status, URL, services and ports (alias: wtc ls; --json for scripts)
wtc exec web bin/test         # a command in this worktree's "web" container
wtc logs web --tail 50        # its logs
wtc compose ps                # any compose command on this worktree's stack
wtc stop                      # stop the containers; data is kept and start resumes them
wtc restart                   # stop, then start: changed services are recreated
wtc down                      # remove this worktree's stack and its volumes

wtc promote fix-billing       # copy a worktree's changes into the current checkout

wtc prune                     # tear down stacks of worktrees you already deleted
wtc clean --dry-run           # preview the full cleanup
wtc clean                     # tear down every stack (deletes volumes), remove worktrees that hold no work

wtc doctor                    # check git, engine, ports, isolation, orphans
wtc skill --install           # install the agent skill
wtc mcp                       # MCP server for AI agents (stdio)
```

## Selecting worktrees

`start`, `stop`, `restart`, `down` and `list` take any number of worktrees; `promote` takes exactly one. `exec`, `logs` and `compose` take one with `-w`.

**With none given**, `start`, `stop`, `restart`, `down`, `exec`, `logs` and `compose` run inside a worktree act on that worktree (the first four say so). `--all` means every worktree. From the main checkout, `start`, `stop` and `restart` act on every worktree; `down` asks which, because it deletes data; `exec`, `logs` and `compose` ask for `-w`. `list` always shows every worktree: `wtc list .` is the current one.

Each worktree can be given as:

| Selector | Example | Matches |
|----------|---------|---------|
| index | `2` | the worktree's stable index (the `Index` column of `wtc list`) |
| branch | `fix-billing` | the branch checked out in the worktree |
| directory name | `myapp-fix-billing` | the basename of the worktree's directory |
| path | `../myapp-fix-billing` | a path, resolved against the current directory (symlinks such as macOS `/tmp` are followed) |
| `.` | `.` | the worktree that contains the current directory |

- A name that matches several worktrees (say, two directories with the same basename in different places) is an error listing them; use the index instead.
- A number is an index, unless it also names a *different* worktree (a branch or directory called `2`). Then `wtc` refuses and asks for the branch, the directory name, or a path — the message suggests one that works from where you are (e.g. `../2`).
- Through MCP, a JSON number is always an index; a string follows the rules above.

## Preparing your compose file

`wtc` looks for `compose.yaml`, `compose.yml`, `docker-compose.yaml`, or `docker-compose.yml` (in that order) at the root of the main checkout. When there is none, it uses the single compose file it finds in `docker/`, `.docker/`, `compose/`, `deploy/`, `infra/` or `.devcontainer/`, and says so. For any other place, or several files to merge, set [`composeFile`](#composefile).

You don't have to change it. Each worktree gets its own host ports either way:

```yaml
# A variable (upper-case name): wtc sets it per worktree and writes it to the worktree's env file
ports:
  - "${BACKEND_PORT:-8000}:8000"

# Hardcoded: wtc remaps it per worktree at runtime; the file stays as it is
ports:
  - "8080:8080"
```

Hardcoded host ports, a fixed `container_name` and a pinned subnet are [remapped at runtime](#runtime-remapping) through a compose override `wtc` generates, which needs Docker Compose 2.24.4 or newer. `wtc start` says what it remapped:

```
ℹ Remapping hardcoded host ports per worktree at runtime (your compose file is unchanged): nginx 8080:80. In env values each goes by a generated name, e.g. ${WTC_NGINX_PORT}.
```

Every port has a name for [`envOverrides`](#envoverrides) and the env file: the variable you wrote, or `WTC_<SERVICE>_PORT` for a hardcoded one (`WTC_NGINX_PORT`; a service's further ports are `WTC_<SERVICE>_<CONTAINER PORT>_PORT`). With an engine that can't remap, `wtc` warns about hardcoded ports instead, and they stay the same in every worktree:

```
⚠ Service "nginx" uses a raw port mapping (8080:80). To enable port isolation, change it to: "${NGINX_PORT:-8080}:80"
```

**Each worktree runs its own compose file.** A branch that adds a service, changes a port or edits a Dockerfile starts what it changed: `wtc` reads ports and remapping from the worktree's file, and never copies the main checkout's over a file the branch tracks.

### Supported port formats

```yaml
# Standard
- "${BACKEND_PORT:-8000}:8000"

# Same var for host and container
- "${FRONTEND_PORT:-5173}:${FRONTEND_PORT:-5173}"

# IP-bound
- "127.0.0.1:${API_PORT:-3000}:3000"

# With protocol
- "${BACKEND_PORT:-8000}:8000/tcp"

# Multiple ports per service
- "${BACKEND_PORT:-8000}:8000"
- "${DEBUG_PORT:-9229}:9229"

# Long-form syntax
- target: 8000
  published: "${BACKEND_PORT:-8000}"
  protocol: tcp
```

### Settings that break isolation

`wtc start` and `wtc doctor` warn about compose settings that make worktree stacks collide or share data (`wtc list` only prints how many there are):

- **Hardcoded host ports, `container_name: db`, and a pinned subnet (`ipam.config`)** — every stack would publish the same ports, use the same container name, or ask for a subnet the main checkout's stack already has, so the second one fails to start. `wtc` [remaps all three at runtime](#runtime-remapping) and only warns when it can't; then write the port as `"${DB_PORT:-5432}:5432"`, remove `container_name` (or make it `${COMPOSE_PROJECT_NAME:-myapp}-db`), and remove the subnet.
- **Host port ranges** (`"8000-8010:8000-8010"`) — not remapped: every stack binds the same ports.
- **`network_mode: host`** — the service listens straight on the host, on the same ports in every stack.
- **Top-level volumes or networks with a fixed `name:` or `external: true`** — every stack shares them. A `name:` that contains `${COMPOSE_PROJECT_NAME}` is per-stack and fine.
- **A host directory outside the repository mounted read-write** (`/data/pg:/var/lib/postgresql/data`) — every stack mounts the same one. Your home directory, sockets and read-only mounts are not reported.
- **A host port written into a service's `environment`** (`KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://127.0.0.1:9092`) — reported by `wtc doctor`: a worktree stack publishes another port, so clients on the host that follow the value reach the main checkout's stack. Write the port as a variable in both places.

### Included compose files

If your compose file pulls in others via the top-level [`include:`](https://docs.docker.com/reference/compose-file/include/) directive, `wtc` follows them recursively — services defined in included files get the same port isolation as top-level ones, and the included files are copied into each worktree alongside the main one.

```yaml
include:
  - ./db/compose.yml
  - path: ./services/api/compose.yml
```

Build contexts in an included file resolve relative to that file's own directory, just as Docker Compose does. (Included files that live outside the repo still have their ports isolated, but aren't copied into the worktree.)

## Heavy stacks

A stack of twenty services is a lot to run once per worktree. Three things keep it light. All three are optional.

### A part of the stack

```bash
wtc start --service web --service worker   # those two and whatever they depend on
wtc start --all-services                    # everything again
```

The selection is remembered for the worktree: a later `wtc start` or `wtc restart` brings up the same services. [`services`](#services) in the config sets the default for every worktree. With a selection, `--wait` and the health in `wtc list` judge only the services that were started.

### Shared services

```json
{ "shared": ["elasticsearch", "kafka"] }
```

A shared service runs once, in the main checkout's stack. A worktree stack leaves it out and reaches the main one under the same name: `wtc` creates the stack without starting it, connects the main checkout's container to the stack's networks with the service name (and its `container_name`) as aliases, and only then starts it, so `kafka:9092` resolves to the shared broker from a worktree container's first moment. `wtc down`, `prune`, `clean` and `wtc compose down` disconnect it again.

- The service must be running in the main checkout (`docker compose up -d elasticsearch`). `wtc start` warns when it is not. After the main checkout recreates the container, run `wtc start` in the worktree again to reconnect it.
- Only the main checkout's own stack is used. When two stacks started from the main checkout's directory both run the service, the one compose would run there by default is connected (its `COMPOSE_PROJECT_NAME`, the compose file's `name:`, or the directory's name); when neither is that one, `wtc` connects none and says so.
- A service that is shared is never started in a worktree, also when it has a profile of its own that you enable.
- A worktree service no longer waits for a shared one (`depends_on` with `service_healthy`): the shared service is expected to be up already.
- Whatever lives in a shared service is shared: indices, topics, queues. A database usually stays per worktree for that reason.
- A worktree publishes no host port for a shared service: from the host it is the main checkout's port.
- Needs Docker Compose 2.24.4 or newer. With an engine that cannot leave a service out of a stack, `wtc start` stops and says so, rather than start a second copy on the main checkout's ports.

### Seeded volumes

```json
{ "seedVolumes": ["postgres_data", "bundle_cache"] }
```

A new stack starts with empty volumes: a database to create, migrate and seed, caches to refill. With `seedVolumes` (or `wtc start --seed`, which copies all of them), the first start copies the main checkout stack's named volumes into the worktree stack's, so it comes up with the data and caches the main checkout already has. After that the two are independent.

- A volume is copied only when the worktree stack does not have it yet, and only when a service this start brings up mounts it: never a [shared service](#shared-services)'s, nor one of a service left out with `--service`. `wtc down` removes the stack's volumes, so the next start seeds again.
- The copy runs in a throwaway container, from an image a container using the volume already runs (or `busybox`, or `WTC_HELPER_IMAGE`). Containers writing to the source volume are paused for the copy and resumed right after, so what is copied is one moment's state. When a writer cannot be paused, nothing is copied and the stack starts with an empty volume; `wtc start` says so. A copy is given up after 30 minutes.
- The source is the volume of the stack seen running from the main checkout; when nothing of it runs, the one named after its `COMPOSE_PROJECT_NAME`, the compose file's `name:`, or the directory. When two stacks of the main checkout both hold the volume, none is copied.
- `true` copies every volume the compose file declares; a list copies those. Volumes with a fixed `name:` are shared anyway and are not copied.

## Monorepos & custom env files

In a monorepo, local env files usually live next to each app (`apps/server/.env.development`) instead of at the repo root, and the filename isn't always `.env`. Use `envFile` plus workspace selectors to keep every worktree's env files consistent:

```bash
# Copy + inject apps/server/.env.development and apps/homepage/.env.development
# into the worktree, in addition to the root env file
wtc start --env .env.development --workspace server --workspace homepage
```

Or make it the project default in `.wtcrc.json`:

```json
{
  "$schema": "https://unpkg.com/worktree-compose/wtc.schema.json",
  "envFile": ".env.development",
  "workspaces": ["server", "homepage"],
  "workspaceEnvOverrides": {
    "server": {
      "DATABASE_URL": "postgresql://postgres:postgres@localhost:${POSTGRES_PORT}/postgres"
    }
  }
}
```

How workspace selection works:

- Workspaces come from `package.json#workspaces` (npm/bun/yarn) or `pnpm-workspace.yaml#packages`. Only directories with a `package.json` count. In a repo that declares no workspaces, `--workspace server` looks for a `package.json` in `server`, `apps/server`, `packages/server`, or `libs/server`.
- `--workspace` matches by package **name**, directory name, or repo-relative path, and may be repeated. On the command line it replaces the configured `workspaces` for that run; `--env` likewise replaces `envFile`.
- The **repo root is always processed** — docker compose interpolates `${POSTGRES_PORT:-5434}` from the root env file, so skipping it would break port isolation. Only the root env file gets `COMPOSE_PROJECT_NAME`.
- Every target gets the allocated port variables. A selected workspace with no env file (and no `.env.example`) is skipped with a warning.
- `workspaceEnvOverrides` keys match a workspace by package name, then by directory name (only when no other workspace shares it), then by repo-relative path.
- `restart` checks `--env` and `--workspace` before stopping anything, so a typo never leaves stacks stopped.

> **Why `--env`, not `--env-file`?** Node.js intercepts `--env-file` in its own argv parsing — even after the script path — so the flag never reaches `wtc`. `--env` is the safe spelling; the config key stays `envFile`. It must be a bare filename such as `.env.development`.

## How It Works

### Stable worktree identity

The first time `wtc` acts on a worktree (`start`, `stop`, …), it records the worktree's **index** (where its ports start) and its **compose project name** in `.git/wtc/state.json`: inside the git directory every worktree shares, never committed. From then on they don't change. `wtc list`, `wtc doctor`, and dry runs only read: they show the identity a new worktree will get without recording it.

- **Removing a worktree never renumbers the others.** (0.2 derived the index from the position in `git worktree list`, so removing worktree 1 silently moved worktree 2 onto new ports and a new project, orphaning its running stack — [#9](https://github.com/mostafasudo/worktree-compose/issues/9).)
- **A new worktree gets the lowest index no record holds.**
- **Renaming the branch keeps the project name**, and **`git worktree move` keeps the index, ports, and project**: `wtc` keeps an id in the worktree's git admin directory (`.git/worktrees/<name>/wtc-id`), which a move keeps and `git worktree remove` deletes. Restart a moved worktree so bind mounts follow the new path.
- **A worktree you delete becomes an orphan.** After `git worktree remove` or `rm -rf`, `wtc list` shows it as `(removed)`. Its index stays reserved, because its stack may still be running on those ports, until `wtc prune` (or `wtc clean`) tears the stack down and forgets it.
- **A worktree git still lists is never an orphan**, even when `wtc` can't start it: a [locked](https://git-scm.com/docs/git-worktree#_commands) worktree whose directory is missing (an unmounted drive) shows as `(locked, missing on disk)` and keeps its index, record, and stack until it is back; `prune` and `clean` leave it alone.

```
git worktree remove ../myapp-spike-cache
git worktree add -b docs ../myapp-docs
wtc list

┌───────┬───────────────────────┬────────┬────────────────────────┬────────────────────────────────────────────────────────────┐
│ Index │ Branch                │ Status │ URL                    │ Ports                                                      │
├───────┼───────────────────────┼────────┼────────────────────────┼────────────────────────────────────────────────────────────┤
│ -     │ main                  │ -      │ -                      │ postgres:5434 backend:8000 frontend:5173                   │
├───────┼───────────────────────┼────────┼────────────────────────┼────────────────────────────────────────────────────────────┤
│ 1     │ feature-auth          │ up     │ http://localhost:25174 │ POSTGRES_PORT=25435 BACKEND_PORT=28001 FRONTEND_PORT=25174 │
├───────┼───────────────────────┼────────┼────────────────────────┼────────────────────────────────────────────────────────────┤
│ 2     │ fix-billing           │ exited │ http://localhost:25175 │ POSTGRES_PORT=25436 BACKEND_PORT=28002 FRONTEND_PORT=25175 │
├───────┼───────────────────────┼────────┼────────────────────────┼────────────────────────────────────────────────────────────┤
│ 3     │ spike-cache (removed) │ up     │ -                      │ POSTGRES_PORT=25437 BACKEND_PORT=28003 FRONTEND_PORT=25176 │
├───────┼───────────────────────┼────────┼────────────────────────┼────────────────────────────────────────────────────────────┤
│ 4     │ docs                  │ down   │ http://localhost:25177 │ POSTGRES_PORT=25438 BACKEND_PORT=28004 FRONTEND_PORT=25177 │
└───────┴───────────────────────┴────────┴────────────────────────┴────────────────────────────────────────────────────────────┘
(removed) = the worktree is gone but its stack/record remains. Run 'wtc prune' to tear it down.
```

**Coming from 0.2?** On the first run, `wtc` gives existing worktrees the same positional indices 0.2 used, and a worktree whose 0.2 stack is still running adopts that stack's index and project (matched by the directory compose ran in). Running stacks are picked up, not duplicated. If `state.json` is ever lost or unreadable, it is rebuilt the same way (an unreadable file is first moved aside as `state.json.bak-<time>`).

### Port Allocation

A stack's host ports are settled the first time it starts, recorded with the worktree in `.git/wtc/state.json`, and kept from then on.

A new port starts from `20000 + default_port + (worktree_index × portStride)`:

| Service  | Main (default) | Worktree 1 | Worktree 2 | Worktree 3 |
|----------|---------------|------------|------------|------------|
| postgres | 5434          | 25435      | 25436      | 25437      |
| backend  | 8000          | 28001      | 28002      | 28003      |
| frontend | 5173          | 25174      | 25175      | 25176      |

When that port is taken, it moves up to the next free one. Taken means: another worktree of this repository holds it, a running container publishes it (another repository's stack on the same formula, say), or something listens on it on the host. So projects with clustered default ports (`8080`, `8081`, `8082`…) and two repositories with the same worktree index never collide.

- **A stack keeps its ports.** Restarting, changing `portStride`, or adding worktrees never moves them.
- **A port moves only when it must:** the stack was not running and something else took the port. `wtc start` then says so (`Port web:3000 moved from 23001 to 23002: 23001 is in use by something else.`), and the env files follow.
- `wtc list` and `wtc doctor` show a stack's recorded ports, or the ports its first start will try.
- Two `wtc start` runs in different worktrees at the same time never settle on the same port: the choice is made and recorded under the registry's lock.
- (If the formula would exceed `65535`, it falls back to `default_port + 100 × index`.)

`portStride` (default `1`) only spreads where new ports start.

### Container isolation and `COMPOSE_PROJECT_NAME`

Each worktree's stack runs as the compose project `{repo}-wt-{index}-{branch}`, lowercased with anything other than `a-z`, `0-9`, and `-` turned into `-` — for example `myapp-wt-1-feature-auth`. Compose names containers, networks, and volumes after the project, so nothing is shared. `{repo}` is the main checkout's directory name (for a bare repository, the repository's own name), so it is the same from every worktree.

`wtc` passes `-p <project>` on every compose call, exports `COMPOSE_PROJECT_NAME` and the allocated ports into compose's environment, and writes `COMPOSE_PROJECT_NAME=<project>` into the worktree's root env file (plus `COMPOSE_FILE` when it [remaps hardcoded settings](#runtime-remapping)). With the default `.env`, a plain `docker compose ps` / `logs` / `exec` (or a Makefile) run inside the worktree therefore reaches the same stack on the same ports. When the branch tracks `.env`, `wtc` leaves it as it is and writes these values to `.env.local`, which compose does not read: plain `docker compose` then misses the stack, so use `wtc compose` / `wtc exec` / `wtc logs`, or pass `-p <project>` as below (`wtc start` says so).

Compose only reads a file named `.env` on its own. With a custom `envFile` such as `.env.development`, pass it explicitly (`docker compose --env-file .env.development ps`) or pass `-p <project>` (the `project` field of `wtc list --json`). `-p` is enough for `ps`, `logs`, and `exec`; `up` also needs `--env-file`, so it loads the [runtime remapping](#runtime-remapping)'s `COMPOSE_FILE` (or run `wtc restart .`).

`${COMPOSE_PROJECT_NAME}` is also available in `envOverrides` and `workspaceEnvOverrides` values, e.g. `"QUEUE_PREFIX": "${COMPOSE_PROJECT_NAME}-jobs"`.

### Runtime remapping

A hardcoded host port (`"8080:80"`), a fixed `container_name` or a pinned subnet would make every worktree stack collide. Instead of asking you to edit the compose file, `wtc` writes a compose override for each worktree stack:

```yaml
# .git/wtc/compose/myapp-wt-1-feature-auth.yaml (generated, rewritten on every start)
services:
  web:
    ports: !override
      - "28081:80"
    container_name: !reset null
    networks:
      default:
        aliases:
          - "web"
networks:
  backend:
    ipam: !reset null
```

- `ports: !override` replaces the service's port list: every entry as written, with only the hardcoded host ports swapped for the worktree's (same IP, protocol, and long-form fields). A plain override can't do this, because compose merges port lists and would still publish `8080`.
- `container_name: !reset null` drops the fixed name, so compose names the containers after the project (`myapp-wt-1-feature-auth-web-1`). The old name stays a network alias on the stack's own networks, so containers that reach the service by it (`DB_HOST=mydb`) still do, and reach this stack's copy. Not on a network every stack shares (fixed `name:` or `external`), where the alias would answer for all of them, nor with `network_mode`.
- `ipam: !reset null` drops a network's pinned subnet (`ipam.config`), and the services' fixed `ipv4_address` / `ipv6_address` on it: two networks cannot hold the same subnet, and the main checkout's stack already has it. The engine picks a free one for each stack.
- The same override carries what [shared services](#shared-services) need (the service gets a profile nothing enables and is taken out of every `depends_on`) and, for a [tracked env file](#env-files), the `.local` sibling as an extra `env_file`.
- Every compose call on the stack (`start`, `stop`, `exec`, teardown) runs with `COMPOSE_FILE` listing the compose file, the worktree's own `compose.override.yaml` if it has one, and this file. `wtc` also writes that `COMPOSE_FILE` into the worktree's root env file, so a plain `docker compose up` run from the worktree's root uses the same ports. (From a subdirectory, compose finds the compose file itself and ignores `COMPOSE_FILE` in `.env`.)
- The file lives in `.git/wtc/compose/`, never in your working tree. `start` rewrites it after syncing the compose file; `stop` and teardown use it as the stack was started. It is deleted when `wtc prune` or `wtc clean` forgets the worktree; a worktree that `clean` keeps also keeps its override, since its env file still lists it.
- `wtc list` shows a remapped port as `<service>:<default port>`, e.g. `web:8080=28081`. In env files and `envOverrides` it goes by a generated name, `WTC_WEB_PORT`.

`!override` and `!reset` need Docker Compose 2.24.4 or newer. `wtc` checks once per run that the engine applies them (`compose config` on a throwaway file; no containers, no daemon) and otherwise remaps nothing and warns as before. It also leaves alone:

- what the worktree's own `compose.override.yaml` (or `docker-compose.override.yml`, …) sets for a service: its `ports` (or `extends`) or `container_name` would be discarded;
- the ports of a service that uses `extends`, which may inherit ports `wtc` can't see;
- the ports of a service from an `include:`d file whose ports use variables: compose fills those in from that file's own `.env`, while an override is filled in from the main project's;
- host port ranges and a hardcoded port too high to move (they stay as they are, with a warning);
- a `container_name` another service joins by name (`network_mode: container:mydb`, `volumes_from`, `ipc`, `pid`): an alias can't stand in for the container itself;
- everything, when you set `COMPOSE_FILE` yourself: in your environment, the root env file, the main checkout's `.env`, `envOverrides`, or a worktree's own `.env` (either `COMPOSE_FILE=` or `COMPOSE_FILE:`), or set a different `COMPOSE_PATH_SEPARATOR` there. A `COMPOSE_FILE` that is exactly the list `wtc` wrote (a worktree's `.env` exported by direnv, say) doesn't count; one you added a file to does.

`wtc doctor` lists what is remapped, or why it can't be.

### File Sync

Git brings a worktree everything the branch tracks. Before every start, `wtc` brings what git cannot, from the main checkout:

- **Untracked files the stack reads**: bind-mount sources (`./certs:/etc/certs`), `env_file` entries, and the files of top-level `secrets:` and `configs:`, when git does not track them. Copied where the worktree has none: never over an existing file, and never into a directory in which the worktree has untracked files of its own. A directory git tracks only in part (a `certs/` with a tracked `.gitkeep`) gets its untracked files. A path built from a variable (`${CERTS_DIR:-./certs}:/etc/certs`) is not followed: list it in [`sync`](#sync). A file that cannot be copied is reported, and the start goes on.
- **What `.worktreeinclude` lists** (gitignore syntax, at the root of the main checkout): untracked files that match, copied the same way.
- **Compose files and Dockerfiles that git does not track** in the worktree (a local, ignored compose file): copied on every start.
- **The paths in [`sync`](#sync)**: copied on every start, replacing what is there. Entries must stay inside the repository; absolute or `../` entries are skipped with a warning.

`wtc start` says what it copied (`Copied untracked files the stack needs from the main checkout: certs/`).

- **A file the worktree's branch tracks is never copied over.** Its compose file and Dockerfiles are the branch's own.
- **A service's data is not copied.** A bind-mounted database file (`*.sqlite3`, `*.db`), a directory that holds one (`PG_VERSION`, `ibdata1`, `dump.rdb`…), or a directory mounted where containers keep state (`/var/lib/…`, `…/data`) is left out: a copy taken while the main checkout's stack writes to it is not a consistent one, and an isolated stack starts with its own. `wtc start` says so. So is a directory with more than 2000 files or 200 MB. List either in `sync` to copy it anyway.
- A file that cannot be read is skipped with a warning; the start goes on.
- Copies are copy-on-write clones where the filesystem has them (APFS, btrfs, XFS), so a large file costs no time or space.
- Symlinks are recreated as symlinks, never followed. `wtc` never writes through a symlink it finds at a destination (it replaces the link) and skips any destination whose directory resolves outside the worktree. Where main has a symlink but the worktree has a real directory, the directory is left alone with a warning.

### Env Files

On every `start` and `restart`, for the root and each selected workspace:

1. **Copy what git cannot bring.** The configured env file, `<envFile>` (default `.env`), is copied fresh from main, falling back to `.env.example`; the root gets an empty file if neither exists, a workspace with neither is skipped. Every other untracked `.env*` file next to it (`.env.local`…) is copied when the worktree has none.
2. **Point `localhost` at this worktree.** In those files, a main-checkout host port after `localhost` (also `127.0.0.1`, `0.0.0.0`, `[::1]`, `host.docker.internal` and `*.localhost`) becomes the worktree's port. `wtc start` names the keys it changed. [`rewriteEnvPorts: false`](#rewriteenvports) turns this off.
3. **Inject** into the configured env file: `COMPOSE_PROJECT_NAME` (with [runtime remapping](#runtime-remapping) also `COMPOSE_FILE`), every port variable, then `envOverrides` (root) or `workspaceEnvOverrides` (that workspace). **A key that already exists is rewritten in place** — comments, ordering, and all other lines are preserved. Keys that don't exist are appended in a marked block, which is replaced on every run and never accumulates.

With a main `.env` of

```bash
POSTGRES_PORT=5434
DATABASE_URL=postgresql://app:app@localhost:5434/app
```

worktree 1 gets, without any configuration:

```bash
POSTGRES_PORT=25435
DATABASE_URL=postgresql://app:app@localhost:25435/app

# --- wtc port overrides ---
COMPOSE_PROJECT_NAME=myapp-wt-1-feature-auth
BACKEND_PORT=28001
WTC_NGINX_PORT=28081
# --- end wtc ---
```

**A tracked env file is never written to.** When the branch tracks the env file (a committed `.env.development`), `wtc` leaves it exactly as the branch has it and writes what it would have changed (rewritten `localhost` values, and for the configured env file the injected keys) to its `.local` sibling, `.env.development.local`: the name dotenv loaders read on top of the file. The rewritten values of the files development reads (`.env`, `.env.development`) also go to `.env.local`, which most loaders, and many projects' own start scripts, read on top of every mode's file; a test or production file's values never do. A `.local` file that is already there keeps what it says: a key it sets itself overrides the tracked file's, so `wtc` does not write that key, and only keeps its own block in the file. A service that reads the tracked file through `env_file:` reads the sibling too. If your app does not read `.local` files, set `envFile` to an untracked file it does read (such as `.env.local`). With a tracked root `.env`, a plain `docker compose` in the worktree does not see the project name: use `wtc compose`, `wtc exec` and `wtc logs` there.

**Nothing shows up in `git status`.** Env files `wtc` writes that git neither tracks nor ignores are added to `.git/info/exclude` (the repository's local ignore file, never committed), and `wtc start` says so.

What to keep in mind:

- **Edits made only in a worktree's copy of the configured env file are lost on the next start.** Put lasting values in main's env file, or in `envOverrides` / `workspaceEnvOverrides`. Other env files in a worktree (`.env.local`) are yours once they exist: `wtc` only corrects ports in the ones it copied.
- **Only `localhost`-style values follow the ports.** A bare `DB_PORT=5432` whose variable the compose file does not use for the port needs an override.
- An override that uses a port variable `wtc` does not have (`${WEB_PORT}` for a hardcoded port, which is `${WTC_WEB_PORT}`) gets a warning that lists the names it knows.

If a worktree's env file is a symlink (for example to main's `.env`), `wtc` replaces the link with a regular copy and never writes through it.

The allocated ports are also exported into the environment of the compose process `wtc` launches. Compose resolves `${VAR:-default}` from the process environment, `--env-file`, and the project `.env` — never from a service's `env_file:`, and never from a custom filename like `.env.development`. Exporting the ports keeps published host ports correct when the project uses a custom `envFile`.

When the compose file is in a subdirectory, the `.env` next to it is the one compose reads for `${VAR}` values: `wtc` copies and fills that one too.

### Repository layouts

Besides a plain clone, `wtc` handles bare repositories with worktrees (the worktree on the repository's default branch acts as the main checkout and is never started, synced into, or removed), submodules, and `--separate-git-dir` checkouts. Locked worktrees work normally; a locked worktree whose directory is missing (an unmounted drive) is skipped with a warning, and its stack and index are kept.

Two layouts don't tell from every worktree which checkout is the main one: a bare repository whose default-branch worktree is mid-rebase, mid-bisect, or on another branch for now, and a `--separate-git-dir` repository seen from a linked worktree. `wtc` remembers the main checkout (in `.git/wtc/state.json`) once it has run there or found it, and uses that. When it can't tell at all, it warns, uses the current checkout's compose and config files for `list`, `doctor`, `stop`, `promote`, and `prune`, records nothing, and refuses `start`, `restart`, and `clean` — they would sync files into, start, or remove checkouts based on the wrong one. The error says how to fix it: check the default branch out in your main worktree, or run `wtc start` from the main checkout.

## Commands

### `wtc start`

```
wtc start [worktrees...] [--all] [--wait] [--wait-timeout <seconds>]
          [--service <name>]... [--all-services] [--seed | --no-seed]
          [--env <name>] [--workspace <name>]... [--no-build]
```

For each selected worktree (inside a worktree: that one; from the main checkout: all): copy the untracked files the stack needs, settle and record its host ports, bring its env files up to date, then run `compose -p <project> up -d --build`. Stops at the first failure, naming the services that failed with their last log lines; on success it prints `wtc list`. A worktree whose directory is missing is refused (see `wtc prune`). The main checkout's own stack is not managed by `wtc`: run `docker compose` there as usual.

| Flag | |
|------|-|
| `--all` | Every worktree, even when run from inside one |
| `--wait` | Return once every service is running and healthy (or has finished with exit code 0). When one is unhealthy or exits with an error, or the time is up, fail with those services and their last log lines |
| `--wait-timeout <seconds>` | How long `--wait` waits (default 300; implies `--wait`) |
| `--service <name>` | Bring up only this service and what it depends on; repeatable; remembered for the worktree (see [a part of the stack](#a-part-of-the-stack)) |
| `--all-services` | Bring up every service again, forgetting `--service` |
| `--seed` / `--no-seed` | Copy the main checkout stack's volumes into a stack that has none yet, or don't, whatever [`seedVolumes`](#seedvolumes) says |
| `--env <name>` | Env filename to copy and inject for this run (default: `envFile`, else `.env`) |
| `--workspace <name>` | Workspace to also inject env into; repeatable (see [Monorepos](#monorepos--custom-env-files)) |
| `--no-build` | Run `compose up -d` without `--build` |

### `wtc stop`

```
wtc stop [worktrees...] [--all]
```

Runs `compose stop`: containers are stopped, **not removed**, and all volumes are kept — including the anonymous ones images like postgres and redis create — so `wtc start` resumes the same containers with their data. `wtc list` shows a stopped stack as `exited`. One failure doesn't stop the rest; the exit code is 1 if any stack failed to stop.

### `wtc restart`

```
wtc restart [worktrees...] [the flags of start]
```

`compose stop`, then everything `start` does, with `up -d --build --remove-orphans`: unchanged services start again, changed ones are recreated (keeping their volumes), and containers of services you removed from the compose file go away. Use it after changing the compose file, a Dockerfile, env values or config. The stack keeps its ports. Env options and selectors are validated before anything is stopped.

### `wtc down`

```
wtc down [worktrees...] [--all] [--keep-volumes]
```

Removes the selected worktrees' stacks: containers, networks and volumes (`compose down -v`). **This deletes the stack's data**; `--keep-volumes` keeps the named volumes. The worktree, its index and its ports stay, so the next `wtc start` brings up a fresh stack in the same place. Inside a worktree it acts on that worktree; from the main checkout the worktrees must be named, or `--all` given. This is how one stack is removed without touching the others: `wtc clean` ends every worktree's. A network that a container of another project is attached to stays, and `wtc down` names it: `wtc` only disconnects the shared containers it connected itself.

### `wtc exec`, `wtc logs`, `wtc compose`

```
wtc exec    [-w <worktree>] <service> <command...>
wtc logs    [-w <worktree>] [services...] [--tail <lines>] [--since <time>] [-f]
wtc compose [-w <worktree>] <compose arguments...>
```

Compose commands on one worktree's stack, with its project name, compose files and ports, from any directory. Inside a worktree they act on that worktree's stack; `-w` names another one.

- `wtc exec web bin/test` runs a command in the stack's running `web` container (no TTY when the terminal is not interactive). Its exit code is `wtc`'s.
- `wtc logs web --tail 50` shows logs; `-f` follows.
- `wtc compose run --rm web bin/setup`, `wtc compose ps`: anything else compose does.

Use these rather than `docker exec <name>`: a `docker exec web …` copied from the project's scripts or Makefile reaches the main checkout's container, because worktree containers are named after their project (`myapp-wt-1-feature-web-1`).

### `wtc list`

```
wtc list [worktrees...] [--json]        # alias: wtc ls
```

Every worktree (or the ones named) with its index, branch, status, URL, and ports, plus a row for main's default ports. Status is `up`, `partial` (with running/total, e.g. `partial 2/3`), `exited` (containers stopped), `down` (no containers), or `?` (no reachable engine); a stack that is up with a service still starting or unhealthy says so, naming the services. A one-shot service that finished with exit code 0 (a migration) does not make a stack `partial`. One-off `docker compose run` containers are not counted. A worktree on a detached HEAD is shown by its directory. Removed worktrees whose record remains are shown as `(removed)`; worktrees git still lists but `wtc` can't start as `(locked, missing on disk)` or `(now the main checkout)`. Read-only: it never writes the registry.

`--json` prints an array of rows to stdout; warnings go to stderr:

| Field | |
|-------|-|
| `index`, `branch`, `path`, `project` | The worktree and its compose project |
| `status`, `running`, `total` | As above |
| `health` | `healthy` (every started service is ready), `starting`, `unhealthy` (one failed its healthcheck, exited with an error, or has no container although the stack should run it), or `null` when nothing runs |
| `url` | The first service whose name contains `frontend`, `web`, `app`, or `ui`; else the first of the config's [`ports`](#ports) (the app you run on the host); else the last port that is not a database's or a broker's. `https` when the service evidently speaks TLS on that port (its healthcheck asks for `https://`, or the port is 443 / 8443) |
| `ports` | Host ports by variable, or by `<service>:<default port>` for a hardcoded one |
| `services` | Every service: `name`, `state` (`running`, `exited`, `created`…, `down` without a container, `shared`), `health`, `exitCode`, and `ports` (`host`, `container`, `url`; `url` is `null` for a port that is not HTTP, such as Postgres's or Redis's) |
| `detached`, `orphan`, `unavailable` | Detached HEAD; removed worktree; `"missing"`, `"main"`, or `null` |

### `wtc promote`

```
wtc promote <worktree> [--force]
```

Copies a worktree's changes into the checkout you run it from (usually main) as uncommitted changes: everything it changed since it branched — committed, staged, unstaged, and untracked — with deleted files deleted and renames applied as delete + add. That includes the branch's changes to its compose files and to env files it tracks. Left out is what `wtc` put into the worktree: untracked env files (`.env`, `.env.local`, … — templates like `.env.example` still promote), untracked copies of the compose files, and the env files it recorded writing. Symlinks are copied as symlinks; directories such as submodules are skipped with a warning. Works without Docker.

It refuses, before writing anything:

- **conflicts** — a file it would touch has uncommitted or untracked changes in the target (unless the target already has identical content). Commit or stash first.
- **reverts** — a file it would touch was also changed (committed) on the target branch since the worktree branched. Promote copies whole files, so this would silently undo those commits. Merge the target branch into the worktree first (the error prints the command), or pass `--force` to overwrite them anyway.
- **unsafe paths** — a path that escapes the repository or passes through a symlinked directory on either side.
- promoting a worktree into itself.

### `wtc clean`

```
wtc clean [--dry-run] [--force] [--keep-worktrees] [--sweep]
```

Ends the session for every worktree:

1. **Tears down every stack `wtc` knows** — all live worktrees and all orphans — with `compose down -v --remove-orphans`. **This deletes their volumes**, including the stacks of worktrees that step 2 keeps and with `--keep-worktrees`. To stop everything but keep the data, use `wtc stop`.
2. **Removes worktrees that hold no work of their own** (skipped entirely with `--keep-worktrees`). Never removed: the main checkout and the worktree you run `clean` from. Kept unless you pass `--force`:
   - uncommitted changes, tracked or untracked — other than the files `wtc` itself wrote there (the untracked env files it injects, and untracked compose/Dockerfile/`sync` copies that still match main). An edit to an env file the branch tracks is your work: `wtc` never writes those;
   - a detached HEAD with commits no branch, tag, or remote contains;
   - submodules with commits not pushed to any remote;
   - locked worktrees.

   Each kept worktree is listed with the reason.
3. **Sweeps leftover containers, networks, and volumes, one at a time — only of stacks this checkout owns:** projects in its registry, or `<repo>-wt-<n>-…` projects whose containers ran from the main checkout, one of its worktrees, or a recorded worktree path. Stacks that are merely *named* like this repo's (another clone with the same directory name) are listed and never removed. Ownership is judged from containers: volumes and networks of a project with **no container left** carry no working directory, so they are listed, never removed — see [leftovers](#troubleshooting).
4. Runs `git worktree prune`, and forgets the records of removed worktrees and torn-down orphans. Worktrees that stay keep their index.

| Flag | |
|------|-|
| `--dry-run` | Print exactly what would be stopped, removed, and swept; change nothing (not even `wtc`'s registry) |
| `--force` | Also remove worktrees with uncommitted changes, unreachable commits, unpushed submodule commits, and locked ones |
| `--keep-worktrees` | Tear down the stacks (deleting their volumes), keep every worktree |
| `--sweep` | Also remove `<repo>-wt-<n>-…` stacks whose working directory no longer exists — e.g. left behind by wtc 0.2 — judged from their containers: volumes or networks with no container left are listed, never removed. Never a stack whose directory exists |

### `wtc prune`

```
wtc prune [--dry-run]
```

Tears down (`compose down -v --remove-orphans`, deleting volumes) and forgets **orphans only**: stacks of worktrees you deleted with `git worktree remove` or `rm -rf`. Live worktrees are not touched — nor is any worktree git still lists, such as a locked one on an unmounted drive; each orphan is re-checked right before teardown. Also runs `git worktree prune` when git still lists worktrees whose directory is gone.

### `wtc doctor`

```
wtc doctor [--json]
```

A ✔ / ⚠ / ✖ checklist with hints: git version; repository and main-checkout detection; config parsed (`.wtcrc.json` or `package.json#wtc`); compose file found and parsed (services, included files); compose engine and version (when it doesn't work, whether `WTC_COMPOSE_COMMAND`, `composeCommand`, or auto-detection chose it); daemon reachable; isolatable ports, including hardcoded ones [remapped at runtime](#runtime-remapping) (or why they can't be); [isolation warnings](#settings-that-break-isolation), host ports written into a service's `environment` among them; shared services; the untracked paths copied into each worktree, and bind-mounted directories too large to copy unasked; missing worktrees; orphaned stacks; each worktree's stack state; and ports of stopped stacks that something else has taken (the next start moves them). Read-only. Exits 1 if any check fails.

### `wtc skill`

```
wtc skill [--install] [--dir <path>]
```

Prints the bundled [agent skill](#agent-skill). `--install` writes it to `~/.claude/skills/worktree-compose/SKILL.md`; `--dir <path>` installs it to `<path>/worktree-compose/SKILL.md` instead.

### `wtc mcp`

Starts the [MCP server](#mcp-server) on stdio.

### What each command does to your data

| Command | Containers | Volumes (your data) | Worktrees |
|---------|-----------|---------------------|-----------|
| `wtc stop` | stopped, kept | kept | kept |
| `wtc restart` | stopped, then started; changed services recreated | kept | kept |
| `wtc down` | removed (the selected stacks only) | **deleted** (those stacks only; kept with `--keep-volumes`) | kept |
| `wtc prune` | removed (deleted worktrees' stacks only) | **deleted** (those stacks only) | — |
| `wtc clean` | removed (every stack) | **deleted** (every stack) | removed unless they hold work; never main or the current one |
| `wtc clean --keep-worktrees` | removed (every stack) | **deleted** (every stack) | kept |

Exit codes: any error exits 1. `stop`, `down`, `clean`, and `prune` also exit 1 when a stack, removal, or sweep failed (worktrees kept on purpose don't count); `doctor` exits 1 when a check fails; `exec` and `compose` exit with the command's own code.

## Configuration (Optional)

`wtc` works zero-config. For project-specific needs, create `.wtcrc.json` at the root of the main checkout:

```json
{
  "$schema": "https://unpkg.com/worktree-compose/wtc.schema.json",
  "composeFile": "docker/compose.yml",
  "services": ["web", "worker"],
  "shared": ["elasticsearch", "kafka"],
  "seedVolumes": ["postgres_data"],
  "sync": [".generated/prisma-client"],
  "ports": { "PORT": 3000 },
  "envFile": ".env.local",
  "workspaces": ["server", "homepage"],
  "envOverrides": {
    "PUBLIC_URL": "https://localhost:${WTC_WEB_PORT}"
  },
  "workspaceEnvOverrides": {
    "server": {
      "QUEUE_PREFIX": "${COMPOSE_PROJECT_NAME}-jobs"
    }
  },
  "composeCommand": "podman compose"
}
```

Or use a `"wtc"` key in `package.json`. (`.wtcrc.json` takes precedence.) The `$schema` line gives editors completion and validation for every key; `wtc` ignores it.

### `composeFile`

The compose file, relative to the repository root, when it is not one of the default names at the root: one path (`"docker/compose.yml"`), or several that compose merges in order, like `-f a -f b` (`["docker-compose.yml", "docker-compose.dev.yml"]`). Relative paths in every file resolve against the first file's directory, as compose resolves them. `wtc` names the files on every compose call and in the worktree's env file, so plain `docker compose` run from the worktree's root uses them too.

### `services`

Services `start` brings up by default, with whatever they depend on, instead of the whole stack. `--service` replaces it for a worktree; `--all-services` brings up everything. See [a part of the stack](#a-part-of-the-stack).

### `shared`

Services a worktree stack does not run itself: it reaches the main checkout's instance under the same name. See [shared services](#shared-services).

### `seedVolumes`

`true`, or the keys of the volumes to copy from the main checkout's stack into a worktree stack the first time it starts. Per-run: `--seed` / `--no-seed`. See [seeded volumes](#seeded-volumes).

### `ports`

Host ports for processes that run outside compose, such as a dev server started on the host: `{ "PORT": 3000, "VITE_PORT": 5173 }`. Each worktree gets its own value for every variable, allocated and kept like a compose port, written to its env file, shown by `wtc list`, and usable in `envOverrides` (`"APP_URL": "http://localhost:${PORT}"`). Variable names are upper-case.

### `rewriteEnvPorts`

`false` leaves `localhost:<port>` values in env files as they are (default `true`; see [env files](#env-files)).

### `sync`

Extra files/directories to copy from main into each worktree on every start, replacing what is there. Untracked files the compose file mounts or reads, and the ones `.worktreeinclude` lists, are [copied by themselves](#file-sync) where a worktree lacks them; use `sync` for what `wtc` cannot see (generated clients, build artifacts), for a large bind-mounted directory, or for a file that must be refreshed every time. Paths are repo-relative; entries that are absolute or leave the repository are skipped with a warning.

### `envFile`

Env filename to copy from main and inject overrides into, for the root and every selected workspace. Defaults to `.env`. Must be a bare filename. Per-run override: `--env`. A file the worktree's branch tracks is never written: its values go to `<envFile>.local` (see [env files](#env-files)).

### `workspaces`

Monorepo workspaces that also get their env file copied and injected, in addition to the root. Accepts package names, directory names, or repo-relative paths. Omitted → root only. Per-run override: `--workspace`. See [Monorepos & custom env files](#monorepos--custom-env-files).

### `envOverrides`

Additional env vars injected into the **root** env file. Values interpolate `${VAR}` with the port variables (a hardcoded port goes by `WTC_<SERVICE>_PORT`), the [`ports`](#ports) variables, and `${COMPOSE_PROJECT_NAME}`. Existing keys are rewritten in place; new keys are appended in the override block. `localhost:<port>` values follow the worktree's ports without an override.

### `workspaceEnvOverrides`

Per-workspace overrides, keyed by workspace package name (a unique directory name or the repo-relative path also work). Applied only to that workspace's env file, with the same interpolation and in-place rewrite behavior as `envOverrides`.

### `portStride`

Spacing between where consecutive worktrees' new ports start (default `1`, a positive integer): `20000 + default_port + worktree_index × portStride`. A port that is taken moves to the next free one by itself, and a stack keeps the ports it has, so this rarely needs setting — see [Port Allocation](#port-allocation).

### `composeCommand`

Which compose tool to use instead of auto-detection: exactly one of `"docker compose"`, `"podman compose"`, `"docker-compose"`, or `"podman-compose"` (a string, or an array such as `["podman", "compose"]`). Repository config is limited to these four so a cloned repository can't make `wtc` run an arbitrary program; anything custom goes in the `WTC_COMPOSE_COMMAND` environment variable, which takes precedence. See [Docker, Podman, OrbStack, Colima, Kiri](#docker-podman-orbstack-colima-kiri).

<a id="docker-podman-orbstack-colima"></a>

## Docker, Podman, OrbStack, Colima, Kiri

`wtc` picks the compose command in this order:

1. **`WTC_COMPOSE_COMMAND`** environment variable — any command, split on whitespace: `WTC_COMPOSE_COMMAND="podman compose"`, an absolute path, or global flags such as `WTC_COMPOSE_COMMAND="docker --context colima compose"`.
2. **`composeCommand`** in `.wtcrc.json` / `package.json#wtc` — one of the four standard commands below.
3. **Auto-detection**, in order: `docker compose` (Compose v2) → `podman compose` → `docker-compose` (standalone, including legacy v1) → `podman-compose`. When more than one is installed, the first whose daemon answers wins, so a quit Docker Desktop doesn't shadow a running Podman machine.

| Engine | How |
|--------|-----|
| Docker Desktop / Docker Engine | `docker compose` (auto-detected) |
| OrbStack, Colima | through the `docker` CLI and its current context (auto-detected); for another context, `WTC_COMPOSE_COMMAND="docker --context <name> compose"` |
| [Kiri](https://runkiri.com) | through the `docker` CLI and the `kiri` context it sets up: after `docker context use kiri`, auto-detected; to keep another context as the default, `WTC_COMPOSE_COMMAND="docker --context kiri compose"` |
| Podman | `podman compose` or `podman-compose` (auto-detected); on macOS and Windows, start its VM with `podman machine start` |
| Anything else (e.g. `nerdctl compose`) | `WTC_COMPOSE_COMMAND` |

Status checks, teardown, and cleanup use the same CLI and global flags as compose, so they always talk to the same daemon. `wtc doctor` shows which engine was picked and its version, and whether its daemon is reachable. `wtc promote` doesn't need an engine at all.

## MCP Server

Built-in [MCP](https://modelcontextprotocol.io/) server, so AI agents can manage their stacks themselves. It works on the git repository of the directory it starts in — your agent's project. Most setups below use the global install; the Claude Code plugin, the Gemini CLI extension and the VS Code one-click link run it through `npx` instead.

It is listed in the official [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.mostafasudo/worktree-compose`, and on [Glama](https://glama.ai/mcp/servers/mostafasudo/worktree-compose), where you can browse its tools and check its quality score.

### Setup

**Claude Code** — for every project:

```bash
claude mcp add --scope user wtc -- wtc mcp
```

(Without `--scope user`, Claude Code registers it for the current project only.) Or share it with your team through a project `.mcp.json`:

```json
{
  "mcpServers": {
    "wtc": { "command": "wtc", "args": ["mcp"] }
  }
}
```

Or install the Claude Code plugin, which adds the MCP server and the [agent skill](#agent-skill) in one step. It runs the server with `npx -y worktree-compose@<version> mcp`, pinned to the release the plugin came with, so it needs no global install:

```bash
claude plugin marketplace add mostafasudo/worktree-compose
claude plugin install worktree-compose@worktree-compose
```

**Gemini CLI** — the extension adds the MCP server and the agent skill:

```bash
gemini extensions install https://github.com/mostafasudo/worktree-compose
```

**VS Code** — [install in VS Code](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522wtc%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522worktree-compose%2522%252C%2522mcp%2522%255D%257D), or:

```bash
code --add-mcp '{"name":"wtc","type":"stdio","command":"wtc","args":["mcp"]}'
```

**Codex**:

```bash
codex mcp add wtc -- wtc mcp
```

Or by hand in `~/.codex/config.toml`:

```toml
[mcp_servers.wtc]
command = "wtc"
args = ["mcp"]
```

**Cursor** — `.cursor/mcp.json`, with the same JSON as `.mcp.json` above.

**Without a global install**, use `npx` with the package name (never `npx wtc`):

```json
{ "command": "npx", "args": ["-y", "worktree-compose", "mcp"] }
```

After upgrading `wtc`, restart your MCP client so it runs the new version.

### Tools

Started inside a worktree, the server's tools act on that worktree's stack unless another is named. The usual loop for an agent: `wtc_start` (returns when the stack is ready, with its ports), `wtc_list` for URLs and per-service state, `wtc_exec` to run commands in a container, `wtc_logs` when something fails, `wtc_down` when the stack is no longer needed.

| Tool | Parameters | What it does | Safety |
|------|-----------|--------------|--------|
| `wtc_start` | `indices?: (number \| string)[]`, `all?: boolean`, `services?: string[]`, `allServices?: boolean`, `wait?: boolean` (default `true`), `waitTimeoutSeconds?: number` (default 300), `seed?: boolean`, `build?: boolean` (default `true`), `envFile?: string`, `workspaces?: string[]` | Same as `wtc start --wait`. The last content item is JSON: the started stacks with their ports | not destructive |
| `wtc_stop` | `indices?`, `all?` | Same as `wtc stop` (`compose stop`) | **destructive**: stops running services; containers and volumes are kept |
| `wtc_restart` | same as `wtc_start` | Same as `wtc restart --wait` | **destructive**: stops running services and recreates changed ones; volumes are kept |
| `wtc_down` | `indices?`, `all?`, `keepVolumes?: boolean` | Same as `wtc down` | **destructive**: deletes the stack's volumes |
| `wtc_list` | `indices?` | First content item is the JSON array of `wtc list --json`; warnings follow as separate items | read-only: never writes the registry |
| `wtc_exec` | `service: string`, `command: string[]`, `worktree?: number \| string`, `timeoutSeconds?: number` (default 600) | Runs the command in the stack's running service container (`compose exec`, no TTY) and returns its exit code and the end of its output. No shell: `["sh", "-c", "…"]` for pipes | **destructive**: the command can delete data in the container or reach the network; a non-zero exit comes back as `isError` |
| `wtc_logs` | `services?: string[]`, `worktree?`, `tail?: number` (default 100), `since?: string` | The end of the stack's logs | read-only |
| `wtc_promote` | `index: number \| string`, `force?: boolean` | Same as `wtc promote`, into the checkout the server runs in | **destructive**: overwrites and deletes files there |
| `wtc_clean` | `force?`, `keepWorktrees?`, `dryRun?`, `sweep?` (all `boolean`) | Same as `wtc clean`: every worktree's stack | **destructive**: deletes volumes, removes worktrees |
| `wtc_prune` | `dryRun?: boolean` | Same as `wtc prune` | **destructive**: deletes removed worktrees' volumes |
| `wtc_doctor` | — | Same checks as `wtc doctor`, as JSON | read-only |

`indices` / `index` / `worktree` take [selectors](#selecting-worktrees): a JSON number is always an index; a string can be an index, branch, directory name, path, or `.`. Omit them for the worktree the server runs in (from the main checkout: every worktree for start, stop and restart; `wtc_down`, `wtc_exec` and `wtc_logs` then need one named).

- `wtc_start` and `wtc_restart` wait for the stack: when a service is unhealthy or exits with an error, or the time is up, the result is `isError: true` naming those services with their last log lines. `wait: false` returns right after `compose up`.
- Tools that change stacks or files (start, stop, restart, down, promote, clean, prune) run one at a time, so a client retry can't launch a second `compose up` for the same stack. `wtc_exec` and `wtc_logs` do not wait in that line.
- Cancelling a request stops the command it started; a request cancelled while it waits its turn does not run at all. Requests with a `progressToken` get progress notifications while compose runs.
- Every tool returns its progress lines. Failures come back as `isError: true` with the reason (including the tail of compose's error output) — also when a teardown or removal inside `wtc_stop`, `wtc_down`, `wtc_clean`, or `wtc_prune` failed.
- Tool annotations mark `wtc_list`, `wtc_logs` and `wtc_doctor` read-only and `wtc_stop`, `wtc_restart`, `wtc_down`, `wtc_exec`, `wtc_promote`, `wtc_clean`, and `wtc_prune` destructive, so clients can ask before running them.
- stdout carries only JSON-RPC; all logging goes to stderr.

## Agent Skill

`wtc` ships an [agent skill](https://docs.claude.com/en/docs/claude-code/skills) ([`SKILL.md`](https://github.com/mostafasudo/worktree-compose/blob/main/SKILL.md)) that teaches AI coding agents the worktree workflow: the loop inside a worktree, the rules that prevent mistakes (read the ports, use `wtc exec` rather than `docker exec <name>`, `down` versus `clean`), commands, config, and the MCP tools. Install the copy that matches your installed version:

```bash
wtc skill --install              # ~/.claude/skills/worktree-compose/SKILL.md
wtc skill --dir ~/my-agent/skills # <dir>/worktree-compose/SKILL.md
wtc skill                        # print it
```

Re-run `wtc skill --install` after upgrading `wtc`.

The Claude Code plugin and the Gemini CLI extension ([Setup](#setup)) bring their own copy of the skill, so with either one you don't need `wtc skill --install`. Update the plugin with `claude plugin update worktree-compose@worktree-compose`, or the extension with `gemini extensions update worktree-compose`, then restart the client.

## Full Example

```bash
cd myapp
npm install -g worktree-compose

git worktree add -b agent-1-auth ../myapp-agent-1
git worktree add -b agent-2-auth ../myapp-agent-2

wtc start --wait
# Worktree 1: BACKEND_PORT=28001 FRONTEND_PORT=25174
# Worktree 2: BACKEND_PORT=28002 FRONTEND_PORT=25175

# Compare side by side
# http://localhost:25174  (agent 1)
# http://localhost:25175  (agent 2)

wtc exec -w agent-1-auth backend npm test

wtc promote agent-1-auth
git add -A && git commit -m "feat: auth from agent 1"

wtc down agent-2-auth # remove one stack
wtc clean --dry-run   # preview the rest
wtc clean             # worktrees with uncommitted work are kept; --force discards them
```

Each agent, working in its own worktree, runs the same loop with no selector at all: `wtc start --wait`, `wtc exec …`, `wtc logs …`, `wtc down`.

## Upgrading

### From 1.x

The [changelog](https://github.com/mostafasudo/worktree-compose/blob/main/CHANGELOG.md#upgrading-from-1x) has the full list.

- **Inside a worktree, a command without a selector means that worktree.** Add `--all` where a script meant every worktree.
- **Compose files and Dockerfiles are not copied over a worktree's tracked ones.** A worktree runs its branch's files; merge or rebase to bring in the main checkout's newer infrastructure.
- **A tracked env file is not written to.** Its values go to `<file>.local`; make sure the app reads that, or set `envFile` to an untracked file it does read. With a tracked root `.env`, use `wtc compose` / `wtc exec` / `wtc logs` instead of plain `docker compose` in the worktree.
- **Changes wtc 1.x left in a worktree's tracked env or compose file** stay until you discard them (`git checkout -- <file>`).
- Stacks keep their ports; `localhost:<port>` env values now follow the worktree by themselves; the port collision warning is gone.
- A cached 1.x MCP server refuses the new registry with "upgrade wtc": upgrade it and restart the client.

### From 0.2

1.0 changed a few behaviors; the [changelog](https://github.com/mostafasudo/worktree-compose/blob/main/CHANGELOG.md#upgrading-from-02) has the full list.

- **Node.js 20+.**
- **Install globally and type `wtc`** — without an install, `npx wtc` runs an unrelated package. Update MCP configs to `"command": "wtc", "args": ["mcp"]`.
- **Indices are stable.** Your existing stacks keep their names on the first run; after that, removing a worktree never shifts the others. Deleted worktrees show as `(removed)` until `wtc prune`.
- **`wtc stop` keeps containers** (`compose stop` instead of `down`); `start` resumes them. Only `down`, `clean` and `prune` remove stacks and volumes.
- **`wtc clean` keeps worktrees that hold work** (uncommitted changes, unreachable commits, unpushed submodule commits, locked) unless you pass `--force`, and only removes Docker resources of stacks it owns. Stale 0.2 stacks that still have containers: `wtc clean --sweep`. 0.2's `wtc stop` kept named volumes, so a worktree deleted after `wtc stop` can leave volumes with no container; `wtc clean` lists those but never removes them. Find them with `docker volume ls --filter label=com.docker.compose.project=<project>` and remove them with `docker volume rm`.
- **`wtc promote`** also aborts when the target branch changed the same files since the worktree branched (`--force` overrides), and untracked files in the target now count as conflicts.

## Requirements

- **Node.js** >= 20
- **Git** 2.17 or newer, with worktree support (2.31+ recommended)
- **Docker** with Compose v2 (`docker compose`), or **Podman** (`podman compose` / `podman-compose`) — see [engines](#docker-podman-orbstack-colima-kiri)
- Docker Compose 2.24.4 or newer to [remap hardcoded host ports, `container_name` and fixed subnets](#runtime-remapping) and for [shared services](#shared-services); with older engines, write host ports as `${VAR:-default}`

## Troubleshooting

Start with **`wtc doctor`**: it checks the engine, the daemon, ports, isolation settings, missing worktrees, and orphaned stacks, and says what to do.

**`npx wtc` does something unexpected** — when worktree-compose isn't installed, it downloads and runs an unrelated npm package named `wtc`. Install globally (`npm install -g worktree-compose`) and type `wtc`, or use `npx worktree-compose <command>`.

**"No compose file found"** — `wtc` looks at the root of the main checkout for `compose.yaml`, `compose.yml`, `docker-compose.yaml`, or `docker-compose.yml`, then for a single compose file in `docker/`, `.docker/`, `compose/`, `deploy/`, `infra/` or `.devcontainer/`. Anywhere else, or when there are several: set [`composeFile`](#composefile).

**A stack is up but a service fails** — `wtc list` names the service; `wtc logs <service>` shows why. `wtc start --wait` fails with both.

**A worktree's stack is missing a file** (a certificate, a local config) — `wtc doctor` lists the untracked paths it copies. For a path the compose file does not mention, add it to `.worktreeinclude` or [`sync`](#sync).

**"Pool overlaps with other one on this address space"** — a network pins a subnet the main checkout's stack already has. `wtc` drops pinned subnets at runtime with Docker Compose 2.24.4 or newer; with an older engine, remove the subnet from the compose file.

**A service cannot reach a shared service** — it must be running in the main checkout (`docker compose up -d <service>`); then run `wtc start` in the worktree again, which reconnects it.

**"No extra worktrees found"** — Create worktrees first: `git worktree add -b my-branch ../my-feature`

**Ports not changing** — `wtc doctor` lists which ports are isolated, and whether hardcoded ones are remapped at runtime or why not (it needs Docker Compose 2.24.4+). Otherwise write host ports as `${VAR:-default}`, with an upper-case variable. A plain `docker compose up` run from a subdirectory of the worktree ignores `COMPOSE_FILE` in `.env` and publishes the hardcoded ports; run it from the worktree's root, or use `wtc restart .`.

**"Bind for 0.0.0.0:25435 failed: port is already allocated"** — `wtc start` moves a port that is taken before it starts a stack, so this means something took the port in between, or two services of the compose file publish the same host port. Run `wtc start` again. If you run `docker compose` yourself with a custom `envFile`, use `wtc compose` instead, or pass `--env-file <envFile>` (Compose only reads `.env` on its own).

**A stack shows as `(removed)`** — its worktree was deleted but its stack or record remains. `wtc prune` tears it down (and frees its index); preview with `wtc prune --dry-run`.

**Leftover containers, networks, or volumes** — `wtc clean --dry-run` shows what `wtc clean` would remove. Leftovers of stacks whose worktree directory no longer exists (e.g. from wtc 0.2) are listed, and removed with `wtc clean --sweep` as long as the stack still has a container (that is where the working directory is recorded). Volumes or networks with no container left, and resources merely *named* like this repo's stacks, are listed and never removed by `wtc`. Inspect one project exactly before removing anything yourself: `docker ps -a --filter label=com.docker.compose.project=<project>` shows nothing for volume-only leftovers, so also run `docker volume ls --filter label=com.docker.compose.project=<project>` and `docker network ls --filter label=com.docker.compose.project=<project>`.

**"Refusing to start worktree stacks: cannot locate the main checkout"** (also `restart`, `clean`) — the repository layout doesn't say which checkout is the main one (see [repository layouts](#repository-layouts)). In a bare repository, check the default branch out in your main worktree again (finish the rebase or bisect), or add a worktree for it; with `--separate-git-dir`, run it from the main checkout (after one `wtc start` there, linked worktrees find it too).

**`wtc clean` kept a worktree** — it prints why (uncommitted changes, unreachable commits, unpushed submodule commits, locked, or the worktree you're in). Commit or push the work, or pass `--force` to discard it.

**"Timed out waiting for the wtc state lock"** — another `wtc` command (or MCP call) is updating `.git/wtc/state.json`; retry when it finishes. If no `wtc` process is running at all, delete the lock file the message names.

**"…was written by a newer wtc (state version N); upgrade wtc."** — an older `wtc` (often an MCP server started by a cached install) met a registry written by a newer one. Upgrade it (`npm install -g worktree-compose@latest`) and restart your MCP client. The older version leaves the file untouched.

**Wrong engine, or the daemon is down** — `wtc doctor` shows which engine was picked and whether its daemon answers. Start the daemon, or set `WTC_COMPOSE_COMMAND` (e.g. `"podman compose"`).

## Contributing

Issues and pull requests are welcome. Found a bug or have an idea? [Open an issue](https://github.com/mostafasudo/worktree-compose/issues) — and if `wtc` saves you time, a ⭐ on the [repo](https://github.com/mostafasudo/worktree-compose) helps others find it. Docs and demos live at [worktree-compose.com](https://www.worktree-compose.com).

## License

[MIT](https://github.com/mostafasudo/worktree-compose/blob/main/LICENSE)
