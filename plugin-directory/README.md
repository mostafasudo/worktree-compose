# worktree-compose plugin for the Claude plugin directory

Gives each git worktree its own Docker Compose stack, so parallel coding agent sessions don't share ports, databases or containers.

## What it runs

This plugin holds only the worktree-compose skill and declares no MCP servers. The skill has Claude run the `wtc` command-line tool, or `npx -y worktree-compose` when `wtc` isn't installed, in Claude Code's shell, so each command goes through your Claude Code permission settings. Those commands run `git` and `docker compose` (or `podman compose`) in your repository and its worktrees. wtc collects no data and sends no telemetry. Privacy policy: https://www.worktree-compose.com/privacy

Requires Node.js 20+, Git 2.17+ and Docker Compose v2 or Podman.

The plugin in the `plugin` folder of this repository adds the wtc MCP server as well.

Full docs: https://github.com/mostafasudo/worktree-compose
