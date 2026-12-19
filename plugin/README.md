# worktree-compose plugin

Gives each git worktree its own Docker Compose stack, so parallel coding agent sessions don't share ports, databases or containers.

The plugin adds:

- the `wtc` MCP server (run through `npx -y worktree-compose@2.1.0 mcp`), so the agent can start a worktree's stack, wait until it is healthy, read its ports and logs, run commands in its containers and remove it
- the worktree-compose agent skill, which teaches the agent the workflow

What it runs: `npx` downloads the worktree-compose package from npm, then the server runs `git` and `docker compose` (or `podman compose`) on your machine, in your repository and its worktrees. It sends no telemetry. Docker or Podman pull images as your compose file asks, as they would without it.

Requires Node.js 20+, Git 2.17+ and Docker Compose v2 or Podman.

Install in Claude Code:

```bash
claude plugin marketplace add mostafasudo/worktree-compose
claude plugin install worktree-compose@worktree-compose
```

The folder also has an Agent Plugins manifest (`plugin.json` and `mcp.json`) and a Grok Build manifest (`.cursor-plugin/plugin.json`) for clients that read those formats.

Full docs: https://github.com/mostafasudo/worktree-compose
