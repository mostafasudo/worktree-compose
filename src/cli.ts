#!/usr/bin/env node
import { Command } from "commander";
import { startCommand } from "./commands/start.js";
import { stopCommand } from "./commands/stop.js";
import { restartCommand } from "./commands/restart.js";
import { listCommand } from "./commands/list.js";
import { promoteCommand } from "./commands/promote.js";
import { cleanCommand } from "./commands/clean.js";
import { pruneCommand } from "./commands/prune.js";
import { downCommand } from "./commands/down.js";
import { composeCommand, execCommand, logsCommand } from "./commands/passthrough.js";
import { doctorCommand } from "./commands/doctor.js";
import { skillCommand } from "./commands/skill.js";
import { startMcpServer } from "./mcp/server.js";
import { error, setLogStream } from "./utils/log.js";
import { VERSION } from "./version.js";

const program = new Command();

program
  .name("wtc")
  .description("Zero-config Docker Compose isolation for git worktrees")
  .version(VERSION)
  // `wtc exec web ls -la` and `wtc compose logs -f`: options after the
  // subcommand's first argument belong to the command being run.
  .enablePositionalOptions();

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

interface StartCliOptions {
  env?: string;
  workspace?: string[];
  build?: boolean;
  all?: boolean;
  service?: string[];
  allServices?: boolean;
  wait?: boolean;
  waitTimeout?: string;
  seed?: boolean;
}

function startCliOptions(options: StartCliOptions) {
  let waitTimeoutSeconds: number | undefined;
  if (options.waitTimeout !== undefined) {
    waitTimeoutSeconds = Number(options.waitTimeout);
    if (!Number.isFinite(waitTimeoutSeconds) || waitTimeoutSeconds <= 0) {
      throw new Error(`Invalid --wait-timeout "${options.waitTimeout}": expected a number of seconds.`);
    }
  }
  return {
    envFile: options.env,
    workspaces: options.workspace,
    build: options.build !== false,
    all: options.all,
    services: options.service,
    allServices: options.allServices,
    // A timeout only makes sense when waiting.
    wait: options.wait || waitTimeoutSeconds !== undefined,
    waitTimeoutSeconds,
    seed: options.seed,
  };
}

const WORKTREES_ARG_HELP =
  "Worktrees by index, branch, directory name, path, or . (none: the worktree you are in; from the main checkout, all)";
const WORKTREE_OPTION = ["-w, --worktree <worktree>", "Worktree whose stack to use (default: the one you are in)"] as const;

function withStartOptions(command: Command): Command {
  return command
    .option(
      "--env <name>",
      'Env filename to copy and inject (default: config "envFile", else ".env")',
    )
    .option(
      "--workspace <name>",
      "Workspace to also inject env into (repeatable)",
      collect,
      [] as string[],
    )
    .option("--no-build", "Skip --build on docker compose up")
    .option("--all", "Every worktree, even when run from inside one")
    .option(
      "--service <name>",
      "Bring up only this service and what it depends on (repeatable; remembered for the worktree)",
      collect,
      [] as string[],
    )
    .option("--all-services", "Bring up every service again, forgetting --service")
    .option("--wait", "Return once every service is running and healthy; fail with their logs otherwise")
    .option("--wait-timeout <seconds>", "How long --wait waits (default 300; implies --wait)")
    .option("--seed", "Copy the main checkout stack's volumes into a stack that has none yet")
    .option("--no-seed", 'Do not copy volumes, whatever "seedVolumes" says');
}

withStartOptions(
  program
    .command("start")
    .description("Start Docker Compose stacks for worktrees")
    .argument("[worktrees...]", WORKTREES_ARG_HELP),
).action(async (worktrees: string[], options: StartCliOptions) => {
  await wrap(() => startCommand(worktrees, startCliOptions(options)));
});

program
  .command("stop")
  .description("Stop the containers of worktree stacks (start resumes them)")
  .argument("[worktrees...]", WORKTREES_ARG_HELP)
  .option("--all", "Every worktree, even when run from inside one")
  .action(async (worktrees: string[], options: { all?: boolean }) => {
    await wrap(() => stopCommand(worktrees, options));
  });

program
  .command("down")
  .description(
    "Remove the stacks of worktrees (down -v: deletes their volumes); the worktrees, their indices and ports stay",
  )
  .argument("[worktrees...]", "Worktrees by index, branch, directory name, path, or . (none: the worktree you are in)")
  .option("--all", "Every worktree's stack")
  .option("--keep-volumes", "Remove containers and networks, keep the volumes")
  .action(async (worktrees: string[], options: { all?: boolean; keepVolumes?: boolean }) => {
    await wrap(() => downCommand(worktrees, options));
  });

program
  .command("exec")
  .description("Run a command in a service container of a worktree's stack")
  .argument("<service>", "Compose service")
  .argument("<command...>", "Command and its arguments")
  .option(...WORKTREE_OPTION)
  .passThroughOptions()
  .action(async (service: string, command: string[], options: { worktree?: string }) => {
    await wrap(() => execCommand(service, command, options));
  });

program
  .command("logs")
  .description("Show the logs of a worktree's stack")
  .argument("[services...]", "Services (default: all)")
  .option(...WORKTREE_OPTION)
  .option("--tail <lines>", "Lines from the end of each service's log", "100")
  .option("--since <time>", "Only logs newer than this (e.g. 10m)")
  .option("-f, --follow", "Keep following the logs")
  .action(
    async (
      services: string[],
      options: { worktree?: string; tail: string; since?: string; follow?: boolean },
    ) => {
      await wrap(() => {
        const tail = Number(options.tail);
        if (!Number.isInteger(tail) || tail < 0) {
          throw new Error(`Invalid --tail "${options.tail}": expected a number of lines.`);
        }
        return logsCommand(services, { ...options, tail });
      });
    },
  );

program
  .command("compose")
  .description("Run any compose command on a worktree's stack (its project, files and ports)")
  .argument("<args...>", "Compose command and its arguments, e.g. ps, or run --rm web bin/setup")
  .option(...WORKTREE_OPTION)
  .allowUnknownOption()
  .passThroughOptions()
  .action(async (args: string[], options: { worktree?: string }) => {
    await wrap(() => composeCommand(args, options));
  });

withStartOptions(
  program
    .command("restart")
    .description("Restart Docker Compose stacks for worktrees")
    .argument("[worktrees...]", WORKTREES_ARG_HELP),
).action(async (worktrees: string[], options: StartCliOptions) => {
  await wrap(() => restartCommand(worktrees, startCliOptions(options)));
});

program
  .command("list")
  .alias("ls")
  .description("List worktrees with status, services, ports and URLs")
  .argument("[worktrees...]", "Only these worktrees (index, branch, directory name, path, or .)")
  .option("--json", "Print machine-readable JSON")
  .action(async (worktrees: string[], options: { json?: boolean }) => {
    await wrap(() => listCommand({ json: options.json, worktrees }));
  });

program
  .command("promote")
  .description("Copy changed files from a worktree into the current checkout")
  .argument("<worktree>", "Worktree by index, branch, directory name, or path")
  .option(
    "--force",
    "Also promote files the current branch changed since the worktree branched (overwrites those commits)",
  )
  .action(async (worktree: string, options: { force?: boolean }) => {
    await wrap(() => promoteCommand(worktree, { force: options.force }));
  });

program
  .command("clean")
  .description(
    "Tear down every worktree stack (down -v: deletes their volumes), remove worktrees that hold no work, sweep leftovers this checkout owns",
  )
  .option(
    "--force",
    "Also remove worktrees with uncommitted changes, commits on no branch, unpushed submodule commits, and locked ones",
  )
  .option("--keep-worktrees", "Tear down stacks (deleting their volumes) but keep every worktree")
  .option("--dry-run", "Show what would be stopped/removed; change nothing")
  .option(
    "--sweep",
    "Also remove <repo>-wt-N-* stacks whose worktree directory no longer exists (e.g. left by wtc 0.2), judged from their containers: volumes or networks with no container left are listed, never removed",
  )
  .action(
    async (options: {
      force?: boolean;
      keepWorktrees?: boolean;
      dryRun?: boolean;
      sweep?: boolean;
    }) => {
      await wrap(() =>
        cleanCommand({
          force: options.force,
          keepWorktrees: options.keepWorktrees,
          dryRun: options.dryRun,
          sweep: options.sweep,
        }),
      );
    },
  );

program
  .command("prune")
  .description("Tear down stacks of deleted worktrees (down -v: deletes their volumes) and forget them")
  .option("--dry-run", "Show what would be pruned; change nothing")
  .action(async (options: { dryRun?: boolean }) => {
    await wrap(() => pruneCommand({ dryRun: options.dryRun }));
  });

program
  .command("doctor")
  .description("Check git, compose, engine, ports and isolation settings")
  .option("--json", "Print machine-readable JSON")
  .action(async (options: { json?: boolean }) => {
    await wrap(() => doctorCommand({ json: options.json }));
  });

program
  .command("skill")
  .description("Print the bundled agent skill (SKILL.md), or install it")
  .option("--install", "Write it to ~/.claude/skills/worktree-compose/SKILL.md")
  .option("--dir <path>", "Install under <path>/worktree-compose/ instead")
  .action(async (options: { install?: boolean; dir?: string }) => {
    await wrap(() => skillCommand(options));
  });

program
  .command("mcp")
  .description("Start the MCP server (stdio transport)")
  .action(async () => {
    // stdout carries JSON-RPC: route every log line (and any stray
    // console.log) to stderr before anything else runs.
    setLogStream("stderr");
    console.log = console.error;
    console.info = console.error;
    console.debug = console.error;
    try {
      await startMcpServer();
    } catch (err) {
      error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  });

async function wrap(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

await program.parseAsync();
