<div align="center">

<img src="https://raw.githubusercontent.com/mostafasudo/worktree-compose/main/worktree-compose.jpg" alt="worktree-compose logo" width="120" />

# worktree-compose · `wtc`

### Zero-config Docker Compose isolation for git worktrees

Every worktree gets its own database, so one branch's migrations don't break the others. Its own containers, ports and `.env` too.

[![npm version](https://img.shields.io/npm/v/worktree-compose?label=npm&color=cb3837&logo=npm)](https://www.npmjs.com/package/worktree-compose)
[![downloads](https://img.shields.io/npm/dm/worktree-compose?color=cb3837)](https://www.npmjs.com/package/worktree-compose)
[![license](https://img.shields.io/npm/l/worktree-compose?color=blue)](https://github.com/mostafasudo/worktree-compose/blob/main/LICENSE)
[![DevHunt](https://img.shields.io/badge/DevHunt-%231%20Product%20of%20the%20Week-ff6154)](https://devhunt.org/tool/worktree-compose)
[![Glama MCP server](https://glama.ai/mcp/servers/mostafasudo/worktree-compose/badges/score.svg)](https://glama.ai/mcp/servers/mostafasudo/worktree-compose)

**[Website](https://www.worktree-compose.com)** · [Guides](https://www.worktree-compose.com/guides) · [Docs](https://github.com/mostafasudo/worktree-compose/blob/main/docs/README.md) · [Changelog](https://github.com/mostafasudo/worktree-compose/blob/main/CHANGELOG.md) · [Agent skill](https://github.com/mostafasudo/worktree-compose/blob/main/SKILL.md)

If `wtc` saves you from a broken dev database, a ⭐ helps other people find it.

<img src="https://raw.githubusercontent.com/mostafasudo/worktree-compose/main/wtc-demo.gif" alt="wtc start gives two git worktrees their own Docker Compose stacks, each with its own database and ports, next to the main checkout" width="820" />

</div>

[Git worktrees](https://git-scm.com/docs/git-worktree) split your code, not your database. Every worktree, one per AI coding agent or developer, still talks to the same dev database: one branch runs a migration, and the others are on a schema their code doesn't know, often with no error that says why. Run the Docker Compose project once per worktree instead, and the stacks collide: `port is already allocated`, container name conflicts, and new worktrees without their `.env`.

`wtc` reads the compose file you already have and gives each worktree a stack of its own: its own database volume, containers, host ports and env files. A migration you run in one worktree stays there. A new database starts empty, so run your migrations in it, or use `wtc start --seed` to begin with a copy of the main checkout's [named volumes](https://github.com/mostafasudo/worktree-compose/blob/main/docs/README.md#seeded-volumes).

A database outside your compose file is still shared, and so are volumes with a fixed `name:`, host port ranges and `network_mode: host`. `wtc doctor` lists the compose settings to change, and [the docs](https://github.com/mostafasudo/worktree-compose/blob/main/docs/README.md#settings-that-break-isolation) say how. Think `docker compose -p` with the rest done for you: env files, free ports, file sync, promote and cleanup.

## How it compares

| | wtc | `docker compose -p` | `claude --worktree` |
|---|---|---|---|
| Separate files per branch | Yes, via git worktree | No | Yes |
| Own database and volumes | Yes | Yes | No, shared |
| `DATABASE_URL` in `.env` points at that database | Automatic for `localhost` URLs, when git ignores `.env` | You edit each `.env` | No |
| Start with a copy of main's data | `wtc start --seed` | By hand | No |
| Own host ports per worktree | Automatic and stable | You pick them | No, shared |
| Config needed | None | Flags on every command | None |
| MCP server for agents | Yes | No | n/a |

## Install

```bash
npm install -g worktree-compose
```

> Type `wtc`, never `npx wtc`: an unrelated npm package has that name. To run it without installing, use `npx worktree-compose <command>`.

## Quick start

```bash
git worktree add -b feature ../myapp-feature
cd ../myapp-feature

wtc start --wait      # build and start this worktree's stack, with its own database and ports; return when it is healthy
wtc exec web npm run migrate   # your migrate command, on this worktree's database only
wtc list              # every stack with its status, URL, services and ports
```

If `web` can't start until its tables exist, leave out `--wait`, run `wtc compose run --rm web npm run migrate`, then `wtc restart --wait`.

When the work is done:

```bash
wtc down              # remove this worktree's stack and its volumes
wtc promote feature   # from your main checkout: copy the worktree's changes in, uncommitted
wtc clean             # tear down every stack (deletes their volumes), remove worktrees that hold no work
```

## Commands

| Command | What it does |
|---------|--------------|
| `wtc start` | Give the stack its ports, copy the untracked files it needs, write its env files, `compose up -d --build`. `--wait` returns when it is healthy; `--service web` starts a part of it |
| `wtc stop` | Stop the containers. Data is kept and `start` resumes them |
| `wtc restart` | Stop, then start: changed services are recreated |
| `wtc down` | Remove a worktree's stack and its volumes; the worktree and its ports stay |
| `wtc list` | Status, health, URL, services and ports of every stack (`--json` for scripts) |
| `wtc exec <service> <command>` | Run a command in a service container of a worktree's stack |
| `wtc logs [services]` | Show a stack's logs |
| `wtc compose <args>` | Any compose command on a worktree's stack |
| `wtc promote <worktree>` | Copy a worktree's changes into the current checkout, uncommitted |
| `wtc prune` | Tear down the stacks of worktrees you deleted (deletes their volumes) |
| `wtc clean` | Tear down every stack (deletes their volumes) and remove worktrees that hold no work. Preview with `--dry-run` |
| `wtc doctor` | Check git, the engine, ports and isolation, and say what to fix |
| `wtc skill --install` | Install the agent skill |
| `wtc mcp` | Start the MCP server on stdio |

Inside a worktree, a command acts on that worktree's stack (`list` shows them all). `start`, `stop`, `restart` and `down` also take worktrees by index, branch, directory name or path, and `--all`. From the main checkout, `start`, `stop` and `restart` without a selector act on every worktree.

## How it works

<div align="center">

<img src="https://raw.githubusercontent.com/mostafasudo/worktree-compose/main/wtc-explainer.gif" alt="worktree-compose explainer: four agents, four worktrees, four stacks" width="820" />

</div>

- **Database.** Each worktree's stack is its own compose project, like `myapp-wt-1-feature`, so your `postgres_data` volume becomes `myapp-wt-1-feature_postgres_data`: same compose file, separate data. It starts empty. `--seed`, or `seedVolumes` in the config, copies the main checkout's volumes in on the first start.
- **Ports.** A worktree's host ports start from `20000 + port + index` (a backend on `8000` is on `28001` in worktree 1), move to the next free port when that one is taken, and then stay: a stack keeps its ports across restarts.
- **Isolation.** Containers and networks are per project too, so the stacks don't see each other.
- **Your compose file stays as it is.** A port written as `${BACKEND_PORT:-8000}:8000` gets the worktree's value. Hardcoded ports, `container_name` and fixed subnets are remapped at runtime by an override `wtc` generates (Docker Compose 2.24.4 or newer). Each worktree runs its own branch's compose file.
- **Env files.** Every start copies the untracked env files from main and writes in the worktree's ports and `COMPOSE_PROJECT_NAME`. `localhost:<port>` values, such as a `DATABASE_URL`, are pointed at the worktree's own ports.
- **Untracked files.** Local certificates and other untracked files the compose file mounts are copied into a worktree that lacks them, as are the files `.worktreeinclude` lists.
- **Nothing in `git status`.** `wtc` never changes a file the branch tracks, and keeps the files it writes out of `git status`.

## Configuration

None is needed. For what a compose file cannot say, add a `.wtcrc.json`:

```json
{
  "$schema": "https://unpkg.com/worktree-compose/wtc.schema.json",
  "services": ["web", "worker"],
  "shared": ["elasticsearch", "kafka"],
  "seedVolumes": ["postgres_data"],
  "envOverrides": {
    "PUBLIC_URL": "https://localhost:${WTC_WEB_PORT}"
  }
}
```

- `services`: what `start` brings up by default, instead of the whole stack.
- `shared`: heavy services a worktree stack does not run itself. It uses the main checkout's.
- `seedVolumes`: volumes copied from the main checkout's stack the first time a worktree's stack starts, so it begins with the same data.
- `envOverrides`: values `wtc` cannot work out. A hardcoded port goes by `WTC_<SERVICE>_PORT`.

The same file sets a compose file in another place, extra files to sync, a custom env file, monorepo workspaces, ports for processes outside compose and the compose command. See [configuration](https://github.com/mostafasudo/worktree-compose/blob/main/docs/README.md#configuration-optional).

## For AI agents

`wtc` has a built-in [MCP](https://modelcontextprotocol.io) server, so a coding agent working in a worktree can run its own stack: start it and wait until it is healthy, read its ports and URLs, run commands in its containers, read its logs, and remove it. In Claude Code:

```bash
claude mcp add --scope user wtc -- wtc mcp
```

Or install the Claude Code plugin, which adds the MCP server and the agent skill in one step:

```bash
claude plugin marketplace add mostafasudo/worktree-compose
claude plugin install worktree-compose@worktree-compose
```

In Gemini CLI, the extension adds both too:

```bash
gemini extensions install https://github.com/mostafasudo/worktree-compose
```

In VS Code, [install it in one click](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522wtc%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522worktree-compose%2522%252C%2522mcp%2522%255D%257D). In Codex, `codex mcp add wtc -- wtc mcp`.

In Kiro, add it in one click:

[![Add to Kiro](https://kiro.dev/images/add-to-kiro.svg)](https://kiro.dev/launch/mcp/add?name=wtc&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22worktree-compose%22%2C%22mcp%22%5D%2C%22disabled%22%3Afalse%2C%22autoApprove%22%3A%5B%5D%7D)

[Setup for Cursor and other clients](https://github.com/mostafasudo/worktree-compose/blob/main/docs/README.md#setup). The server is listed in the official [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.mostafasudo/worktree-compose` and on [Glama](https://glama.ai/mcp/servers/mostafasudo/worktree-compose).

To teach an agent the workflow, install the [agent skill](https://github.com/mostafasudo/worktree-compose/blob/main/SKILL.md) with `wtc skill --install`, or with `npx skills add mostafasudo/worktree-compose`.

## Requirements

Node.js 20+, Git 2.17+, and Docker Compose v2 or Podman. OrbStack, Colima and [Kiri](https://runkiri.com) work through the `docker` CLI.

## Docs

The [full documentation](https://github.com/mostafasudo/worktree-compose/blob/main/docs/README.md) has every command and flag, [how ports, env files and remapping work](https://github.com/mostafasudo/worktree-compose/blob/main/docs/README.md#how-it-works), [engines](https://github.com/mostafasudo/worktree-compose/blob/main/docs/README.md#docker-podman-orbstack-colima-kiri), [troubleshooting](https://github.com/mostafasudo/worktree-compose/blob/main/docs/README.md#troubleshooting) and [upgrading](https://github.com/mostafasudo/worktree-compose/blob/main/docs/README.md#upgrading).

## Contributing

Issues and pull requests are welcome. [Open an issue](https://github.com/mostafasudo/worktree-compose/issues) for a bug or an idea, and if `wtc` saves you time, a ⭐ helps others find it.

## Privacy and support

`wtc` collects no data and sends no telemetry: it runs `git` and `docker compose` on your machine. [Privacy policy](https://www.worktree-compose.com/privacy). For help, [open an issue](https://github.com/mostafasudo/worktree-compose/issues) or email sudomostafa@gmail.com.

## License

[MIT](https://github.com/mostafasudo/worktree-compose/blob/main/LICENSE)
