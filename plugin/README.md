# worktree-compose plugin for Claude Code

Gives each git worktree its own Docker Compose stack, so parallel Claude Code sessions don't share ports, databases or containers.

The plugin adds:

- the `wtc` MCP server (run through `npx -y worktree-compose mcp`), so Claude can start a worktree's stack, wait until it is healthy, read its ports and logs, run commands in its containers and remove it
- the worktree-compose agent skill, which teaches Claude the workflow

Requires Node.js 20+, Git 2.17+ and Docker Compose v2 or Podman.

Install:

```bash
claude plugin marketplace add mostafasudo/worktree-compose
claude plugin install worktree-compose@worktree-compose
```

Full docs: https://github.com/mostafasudo/worktree-compose
