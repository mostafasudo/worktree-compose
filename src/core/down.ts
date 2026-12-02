import { buildContext } from "../context.js";
import { implicitScopeNote, selectScope } from "../selectors.js";
import { reportContextWarnings, throwIfAborted } from "./compose.js";
import { teardownStack } from "./teardown.js";
import type { WorktreeSelector } from "../selectors.js";
import type { Reporter } from "../utils/log.js";
import type { CoreIo } from "./types.js";

export interface DownOptions {
  /** Worktrees whose stack to remove; none: the current one. */
  worktrees?: WorktreeSelector[];
  /** Every worktree's stack. */
  all?: boolean;
  /** Keep the stack's named volumes (its data); only containers and networks go. */
  keepVolumes?: boolean;
}

export interface DownResult {
  removed: { index: number; branch: string; project: string }[];
  failed: { index: number; branch: string; project: string; error: string }[];
  /** Stacks that could not be removed (non-zero → exit 1 / MCP isError). */
  failures: number;
}

/**
 * Remove the stacks of the selected worktrees: containers, networks and —
 * unless `keepVolumes` — volumes (`compose down -v`). The worktrees, their
 * indices and their ports stay, so the next `start` brings up a fresh
 * stack in the same place. This is how one worktree's stack is taken down
 * without touching anyone else's: `clean` ends every worktree's.
 *
 * From the main checkout nothing is assumed: the worktrees must be named,
 * or `all` given.
 */
export async function downWorktrees(
  options: DownOptions,
  reporter: Reporter,
  io: CoreIo,
): Promise<DownResult> {
  // A stack is torn down by its project even when its compose file is gone.
  const ctx = buildContext({}, { cwd: io.cwd, probeStacks: true, allowMissingCompose: true });
  reportContextWarnings(ctx, reporter, { isolation: false });
  const result: DownResult = { removed: [], failed: [], failures: 0 };
  if (ctx.worktrees.length === 0) {
    reporter.warn("No worktrees to take down.");
    return result;
  }

  const scope = selectScope(ctx.worktrees, options.worktrees, ctx.cwd, options.all);
  if (!scope.implicit && !options.all && !(options.worktrees && options.worktrees.length > 0)) {
    throw new Error(
      `Name the worktrees whose stack to remove (index, branch, directory, path), or pass --all for every worktree. ` +
        (options.keepVolumes ? `Its volumes are kept.` : `Removing a stack deletes its volumes (its data).`),
    );
  }
  if (scope.implicit) reporter.info(implicitScopeNote(scope.implicit));
  const engine = ctx.getEngine();

  for (const wt of scope.targets) {
    throwIfAborted(io);
    const entry = { index: wt.index, branch: wt.branch, project: wt.project };
    reporter.info(`Removing ${wt.project}${options.keepVolumes ? " (keeping its volumes)" : " and its volumes"}...`);
    const outcome = await teardownStack(ctx, engine, { project: wt.project, index: wt.index, path: wt.path }, io, {
      keepVolumes: options.keepVolumes,
    });
    if (outcome.ok) {
      reporter.success(`Removed the stack of worktree ${wt.index} (${wt.branch})`);
      if (outcome.leftNetworks?.length) {
        reporter.warn(
          `${outcome.leftNetworks.join(", ")} ${outcome.leftNetworks.length === 1 ? "is" : "are"} still there: a container that is not this stack's is attached, and wtc did not connect it. ` +
            `Disconnect it, then run 'wtc down' again.`,
        );
      }
      result.removed.push(entry);
    } else {
      reporter.warn(`Could not remove ${wt.project}: ${outcome.error}`);
      result.failed.push({ ...entry, error: outcome.error ?? "unknown error" });
    }
  }
  result.failures = result.failed.length;
  return result;
}
