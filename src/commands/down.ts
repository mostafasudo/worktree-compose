import { downWorktrees } from "../core/down.js";
import type { DownOptions } from "../core/down.js";
import { consoleReporter } from "../utils/log.js";

export async function downCommand(worktrees: string[], options: Omit<DownOptions, "worktrees"> = {}): Promise<void> {
  const result = await downWorktrees({ ...options, worktrees }, consoleReporter, { live: true });
  if (result.failures > 0) process.exitCode = 1;
}
