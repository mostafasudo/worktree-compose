---
name: worktree-compose
description: Run several git worktrees in parallel, each with its own isolated Docker Compose stack (ports, containers, networks, volumes), using worktree-compose (`wtc`). Use when starting, stopping, inspecting, or removing a worktree's Docker stack, finding its ports or URL, running commands or reading logs in its containers, promoting a worktree's changes, configuring `.wtcrc.json`, or calling the wtc MCP tools (`wtc_start`, `wtc_list`, `wtc_exec`, …).
---

# worktree-compose (`wtc`)

`wtc` gives every git worktree its own Docker Compose stack: its own host ports, containers, networks, and volumes, from the repo's existing compose file. Docs: https://www.worktree-compose.com

## Invoke it as `wtc`

- Installed globally: `npm install -g worktree-compose`, then run `wtc <command>`.
- Never run `npx wtc`: an unrelated npm package is named `wtc`. Without a global install, use `npx worktree-compose <command>`.
- Run it from the worktree you work in. Config comes from the main checkout; the compose file is the worktree's own.

## The loop, from inside a worktree

```bash
wtc start --wait          # this worktree's stack: ports, env files, compose up -d --build; returns when healthy
wtc list . --json         # its ports, URL, and every service's state and health
wtc exec web bin/test     # a command in this worktree's own "web" container
wtc logs web --tail 50    # why a service fails
wtc restart --wait        # after changing the compose file, a Dockerfile, env values or config
wtc down                  # done: remove this stack and its volumes
```

Inside a worktree, `start`, `stop`, `restart`, `down`, `exec`, `logs` and `compose` without a selector act on **that worktree only**; `list` shows every worktree (`wtc list .` is this one). Other selectors: the stable **index** (`2`), the **branch**, the **directory name**, a **path**, or `.`; `--all` means every worktree. From the main checkout, `start` / `stop` / `restart` without a selector act on every worktree, and `down` must be told which.

## Rules that prevent mistakes

- **Read the ports, never assume them.** A worktree's ports differ from the compose file's. Take them from `wtc start`'s output or `wtc list --json` (`url`, `ports`, `services[].ports[].url`).
- **Use `wtc exec` / `wtc logs` / `wtc compose`, not `docker exec <name>`.** Container names in the project's scripts and Makefiles (`web`, `db`…) belong to the main checkout's stack: `docker exec web …` from a worktree runs in the wrong stack. `wtc compose <args>` runs any compose command on the worktree's stack.
- **`wtc down` removes one stack; `wtc clean` removes all of them.** `clean` and `prune` delete volumes of other worktrees too: get the user's go-ahead, preview with `--dry-run`, and never add `--force` unasked.
- **Do not commit wtc's files.** `wtc` never changes a tracked file and keeps what it writes out of `git status`, so `git status` in a worktree shows your work only.
- A stack that fails to start: the error names the services that are not ready and shows their last log lines. Fix, then `wtc restart --wait`.

## Commands

| Command | Effect |
|---------|--------|
| `wtc start [wt...] [--wait] [--wait-timeout <s>] [--service <name>]... [--all-services] [--seed] [--all] [--env <file>] [--workspace <ws>]... [--no-build]` | Settle the stack's host ports (kept from then on), copy the untracked files it needs from main, write its env files, remap hardcoded ports / `container_name` / fixed subnets at runtime, `compose up -d --build`. `--wait`: return when every service is running and healthy, or fail with the reason. `--service`: only those services and their dependencies (remembered for the worktree; `--all-services` forgets). `--seed`: copy the main stack's volumes into a stack that has none yet. |
| `wtc stop [wt...] [--all]` | `compose stop`. Containers and **all volumes are kept**; `start` resumes. |
| `wtc restart [wt...] [same flags as start]` | `compose stop`, then start with `--remove-orphans`; changed services are recreated, volumes kept. |
| `wtc down [wt...] [--all] [--keep-volumes]` | `compose down -v` on the selected stacks (**deletes their volumes**). Worktree, index and ports stay. |
| `wtc list [wt...]` / `wtc ls` `[--json]` | Read-only. Rows: `index, branch, path, project, status, health, running, total, url, ports, services, detached, orphan, unavailable`. `status`: `up`, `partial`, `exited`, `down`, `?`. `health`: `healthy`, `starting`, `unhealthy` (a service failed, or one the stack should run has no container), or null. `services[]`: `name, state, health, exitCode, ports[{host, container, url}]` (`url` is null for a non-HTTP port such as a database's); state `shared` = the main checkout's instance is used. |
| `wtc exec [-w <wt>] <service> <command...>` | Run a command in a running service container of the stack; its exit code is passed through. |
| `wtc logs [-w <wt>] [services...] [--tail <n>] [--since <t>] [-f]` | The stack's logs. |
| `wtc compose [-w <wt>] <args...>` | Any compose command on the stack, with its project, files and ports (`wtc compose run --rm web bin/setup`). |
| `wtc promote <wt> [--force]` | Copy the worktree's changes (committed since it branched, staged, unstaged, untracked; deletions too) into the checkout you run it from, uncommitted. Leaves out the env files wtc wrote. |
| `wtc prune [--dry-run]` | Tear down (`down -v`, **deletes volumes**) and forget stacks of worktrees that were already deleted. |
| `wtc clean [--dry-run] [--force] [--keep-worktrees] [--sweep]` | `down -v` on **every** stack (**deletes all their volumes**), remove worktrees that hold no work, sweep leftovers this checkout owns. |
| `wtc doctor [--json]` | Diagnose git, compose file, config, engine + daemon, ports and what is remapped, isolation problems, untracked files copied into worktrees, orphans, busy ports. Exit 1 on any ✖. |
| `wtc skill [--install] [--dir <path>]` | Print this skill, or install it to `~/.claude/skills/worktree-compose/SKILL.md` (or `<path>/worktree-compose/`). |
| `wtc mcp` | MCP server on stdio. |

## What start does to a worktree

- **Ports.** Recorded per worktree in `.git/wtc/state.json` and kept. A new port starts from `20000 + default + index × portStride` and moves to the next free one when taken (another worktree, another repository, anything on the host). A stopped stack's port that something else took moves at the next start, which says so.
- **Compose file.** The worktree's own: a branch can add services or change ports and start them. Hardcoded host ports, `container_name` (kept as a network alias) and pinned subnets are remapped by a generated override in `.git/wtc/compose/` (Docker Compose 2.24.4+). The compose file is never edited.
- **Untracked files.** Bind-mount sources, `env_file`s and secret / config files that git does not track, and what `.worktreeinclude` lists, are copied from main where the worktree lacks them. Not copied unasked: a service's data (database files and directories, mounts at `/var/lib/…` or `…/data`) and directories over 2000 files or 200 MB. Add those to `sync` if the worktree needs main's.
- **Env files.** The configured env file (default `.env`) is copied fresh from main on every start; other untracked `.env*` files are copied when missing. Then `wtc` writes `COMPOSE_PROJECT_NAME`, `COMPOSE_FILE` when needed, the port variables, and `envOverrides`. `localhost:<port>` values are pointed at the worktree's ports. Edits made only in a worktree's copy of the configured env file are lost on the next start: put lasting values in main's file or in `envOverrides`.
- **Tracked files are never written.** A tracked env file stays as the branch has it; its values go to `<file>.local` (a key that file already sets itself is left alone), and those of `.env` / `.env.development` to `.env.local` as well. If the app reads neither, set `envFile` to an untracked file it does read.
- **Plain `docker compose`** in a worktree reaches its stack from the worktree's root when the env file is an untracked `.env`; with another `envFile`, add `--env-file .env.development`. When the branch tracks `.env`, wtc's values are in `.env.local`, which compose does not read: plain `docker compose` misses the stack there, so use `wtc compose`. `wtc compose` works in every case.
- **Port names.** A port written `${VAR:-8000}:8000` is `VAR`. A hardcoded one is `WTC_<SERVICE>_PORT` (`WTC_WEB_PORT`; further ports `WTC_WEB_443_PORT`). Both are in the env file and usable in `envOverrides`.
- **Project.** `{repo}-wt-{index}-{branch}`, sanitized (`myapp-wt-1-feature-auth`). Index and project never change; removing a worktree never renumbers the others. A deleted worktree shows as `(removed)` until `wtc prune`.

## Config (optional)

`.wtcrc.json` at the root of the main checkout, or `"wtc"` in `package.json`. Schema: `https://unpkg.com/worktree-compose/wtc.schema.json`.

| Key | Meaning |
|-----|---------|
| `services` | Services `start` brings up by default (with dependencies), instead of all. |
| `shared` | Services a worktree stack does not run: it uses the main checkout's instance under the same name. They must be running in the main checkout. Their data is shared. |
| `seedVolumes` | `true` or volume keys: copied from the main stack into a worktree stack the first time it starts. |
| `envOverrides` | Variables for the root env file. Values interpolate `${VAR}` port variables and `${COMPOSE_PROJECT_NAME}`. |
| `ports` | Ports for processes outside compose: `{ "PORT": 3000 }`. One value per worktree, in its env file. |
| `composeFile` | A compose file elsewhere than the root, or several to merge. |
| `sync` | Extra paths copied from main on every start. |
| `envFile`, `workspaces`, `workspaceEnvOverrides` | Custom env filename; monorepo workspaces that also get env files. |
| `rewriteEnvPorts` | `false`: leave `localhost:<port>` env values as they are. |
| `portStride`, `composeCommand` | Where new ports start; which compose tool (`WTC_COMPOSE_COMMAND` for custom commands). |

## MCP tools

Register it in Claude Code for every project with `claude mcp add --scope user wtc -- wtc mcp` (Codex: `codex mcp add wtc -- wtc mcp`; other clients: `"command": "wtc", "args": ["mcp"]`). The server acts on the repository of the directory it starts in; started inside a worktree, tools without a worktree act on that worktree.

| Tool | Parameters | Notes |
|------|-----------|-------|
| `wtc_start` | `indices?`, `all?`, `services?`, `allServices?`, `wait?` (default true), `waitTimeoutSeconds?`, `seed?`, `build?` (default true), `envFile?`, `workspaces?` | Returns when the stack is ready; last content item is JSON with the started stacks and their ports. Failure names the services that are not ready, with logs. |
| `wtc_stop` | `indices?`, `all?` | **Destructive**: stops running services. Keeps containers and volumes. |
| `wtc_restart` | same as `wtc_start` | **Destructive**: stops running services and recreates changed ones. Keeps volumes. |
| `wtc_down` | `indices?`, `all?`, `keepVolumes?` | **Destructive**: deletes the stack's volumes. |
| `wtc_list` | `indices?` | First content item is the JSON array of `wtc list --json`. Read-only. |
| `wtc_exec` | `service`, `command: string[]`, `worktree?`, `timeoutSeconds?` | **Destructive**: runs any command, which can delete data in the container. Exit code and the end of the output; non-zero exit is an error result. No shell: `["sh", "-c", "…"]` for pipes. |
| `wtc_logs` | `services?`, `worktree?`, `tail?`, `since?` | Read-only. |
| `wtc_promote` | `index`, `force?` | **Destructive**: overwrites files in the checkout the server runs in. |
| `wtc_clean` | `force?`, `keepWorktrees?`, `dryRun?`, `sweep?` | **Destructive**: every worktree's stack and volumes. |
| `wtc_prune` | `dryRun?` | **Destructive**: deleted worktrees' stacks. |
| `wtc_doctor` | — | JSON. Read-only. |

`indices` is an array of numbers (always indices) or strings (index, branch, directory name, path, `.`). Failures return `isError: true` with the reason. Tools that change stacks run one at a time; cancelling a request stops its compose command.

## Troubleshooting

- Start with `wtc doctor`.
- "No compose file found": the main checkout has none at its root and none in a usual subdirectory; set `composeFile`.
- A service cannot reach a shared one: start it in the main checkout (`docker compose up -d <service>`), then `wtc start` again.
- A stack shows `(removed)`: its worktree was deleted. `wtc prune`.
- "…was written by a newer wtc": upgrade wtc (`npm install -g worktree-compose@latest`) and restart the MCP client.
