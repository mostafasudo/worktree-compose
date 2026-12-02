import { composeSubcommand, execArgs, logsArgs, resolveStackCall, runAttached } from "../core/passthrough.js";
import { unlinkSharedServices } from "../core/shared.js";
import type { LogsOptions } from "../core/passthrough.js";

/** `wtc compose [-w <worktree>] <args…>`: any compose command on the worktree's stack. */
export async function composeCommand(args: string[], options: { worktree?: string }): Promise<void> {
  if (args.length === 0) throw new Error("Give a compose command to run, e.g. 'wtc compose ps'.");
  const call = resolveStackCall(options.worktree, { live: true });
  // The main checkout's shared containers sit on the stack's networks: `down` cannot remove
  // those otherwise. A dry run changes nothing, so it must not disconnect them either.
  const { command, dryRun } = composeSubcommand(args);
  if (command === "down" && !dryRun) unlinkSharedServices(call.engine, call.worktree.project, call.mainDirs);
  process.exitCode = await runAttached(call, args);
}

/** `wtc exec [-w <worktree>] <service> <command…>`: a command in a running service container. */
export async function execCommand(
  service: string,
  command: string[],
  options: { worktree?: string },
): Promise<void> {
  if (command.length === 0) throw new Error(`Give a command to run in "${service}", e.g. 'wtc exec ${service} sh'.`);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  process.exitCode = await runAttached(
    resolveStackCall(options.worktree, { live: true }),
    execArgs(service, command, interactive),
  );
}

/** `wtc logs [-w <worktree>] [services…]`: the stack's logs. */
export async function logsCommand(
  services: string[],
  options: { worktree?: string } & Omit<LogsOptions, "services">,
): Promise<void> {
  process.exitCode = await runAttached(
    resolveStackCall(options.worktree, { live: true }, { readOnly: true }),
    // In a terminal compose colours the service names itself.
    logsArgs({ ...options, services }).filter((a) => a !== "--no-color" || !process.stdout.isTTY),
  );
}
