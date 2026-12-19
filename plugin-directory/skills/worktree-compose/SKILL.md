---
name: worktree-compose
description: Run several git worktrees in parallel, each with its own isolated Docker Compose stack (ports, containers, networks, volumes, env files), using worktree-compose (wtc). Use when starting, stopping, inspecting or removing a worktree's Docker stack, finding its ports or URL, running commands or reading logs in its containers, or when parallel worktrees of one compose project collide on ports, container names or the database.
---

# worktree-compose (wtc)

wtc gives every git worktree its own Docker Compose stack, from the repository's existing compose file: its own host ports, containers, networks, volumes and env files. Docs: https://www.worktree-compose.com

## Run it

- If `wtc` is on the PATH, run `wtc <command>`.
- Otherwise run `npx -y worktree-compose <command>`, which downloads it from npm. Never run `npx wtc`: an unrelated npm package has that name.
- It needs Node.js 20+, Git and Docker Compose v2 or Podman. No config is needed.
- Run it from the worktree you work in.

For the full reference (every flag, the config file, troubleshooting), run `wtc skill`, or `npx -y worktree-compose skill`, and read what it prints. It matches the installed version.

## The loop, from inside a worktree

```bash
wtc start --wait          # this worktree's stack: ports, env files, compose up; returns when healthy
wtc list . --json         # its ports, URL, and each service's state and health
wtc exec web bin/test     # a command in this worktree's own "web" container
wtc logs web --tail 50    # why a service fails
wtc restart --wait        # after changing the compose file, a Dockerfile or env values
wtc down                  # done: remove this stack and its volumes
```

Inside a worktree, `start`, `stop`, `restart`, `down`, `exec`, `logs` and `compose` act on that worktree only. `wtc list` shows every worktree. Other worktrees are picked by index (`2`), branch, directory name or path.

## Rules that prevent mistakes

- Read the ports, never assume them. A worktree's ports differ from the compose file's. Take them from the output of `wtc start` or `wtc list --json`.
- Use `wtc exec`, `wtc logs` and `wtc compose <args>`, not `docker exec <name>`. Container names in the project's scripts belong to the main checkout's stack.
- `wtc down` removes one stack and its volumes. `wtc clean` and `wtc prune` delete other worktrees' volumes too: ask the user first, preview with `--dry-run`, and never add `--force` unasked.
- Don't commit wtc's files. wtc never changes a tracked file, so `git status` shows only your work.
- If a stack fails to start, the error names the services that are not ready and shows their last log lines. Fix the cause, then run `wtc restart --wait`.
- Start any diagnosis with `wtc doctor`.
