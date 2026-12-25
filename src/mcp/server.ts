import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { startWorktrees } from "../core/start.js";
import { restartWorktrees } from "../core/restart.js";
import { stopWorktrees } from "../core/stop.js";
import { listWorktrees } from "../core/list.js";
import { promoteWorktree } from "../core/promote.js";
import { clean } from "../core/clean.js";
import { prune } from "../core/prune.js";
import { doctor } from "../core/doctor.js";
import { downWorktrees } from "../core/down.js";
import { execArgs, logsArgs, resolveStackCall, runCaptured } from "../core/passthrough.js";
import { throwIfAborted } from "../core/compose.js";
import { CollectingReporter } from "../utils/log.js";
import { VERSION } from "../version.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import type { CoreIo } from "../core/types.js";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/** What an operation hands back besides its progress lines. */
interface ToolOutcome {
  /** Extra content items, each its own text block (e.g. pure JSON first). */
  extra?: string[];
  /** The operation ran but something failed (a stack could not be stopped…). */
  isError?: boolean;
}

function text(...parts: (string | undefined)[]): ToolResult {
  return {
    content: parts
      .filter((p): p is string => p !== undefined && p !== "")
      .map((p) => ({ type: "text" as const, text: p })),
  };
}

const PROGRESS_INTERVAL_MS = 5_000;

/**
 * Progress notifications for a request that asked for them (progressToken):
 * one per reported line, throttled, plus a heartbeat carrying the latest
 * compose output line while a long `up --build` runs.
 */
function progressSender(extra: Extra | undefined): {
  note: (message: string) => void;
  stop: () => void;
} {
  const token = extra?._meta?.progressToken;
  if (token === undefined || !extra) return { note: () => {}, stop: () => {} };
  let count = 0;
  let last = "";
  let lastSent = 0;
  const send = (message: string) => {
    lastSent = Date.now();
    void extra
      .sendNotification({
        method: "notifications/progress",
        params: { progressToken: token, progress: ++count, message },
      })
      .catch(() => {});
  };
  const timer = setInterval(() => {
    if (Date.now() - lastSent >= PROGRESS_INTERVAL_MS && last) send(last);
  }, PROGRESS_INTERVAL_MS);
  timer.unref?.();
  return {
    note: (message: string) => {
      last = message;
      if (Date.now() - lastSent >= 1_000) send(message);
    },
    stop: () => clearInterval(timer),
  };
}

/**
 * Serializes the tools that change stacks or files (start, stop, restart,
 * clean, prune, promote). A client that times out and retries `wtc_start`
 * must not launch a second `compose up` for the same project while the
 * first is still building, and a promote must not copy files while a clean
 * removes the worktree: each call waits its turn. A request cancelled while
 * it waits never runs.
 */
let mutating: Promise<unknown> = Promise.resolve();
function exclusive<T>(io: CoreIo, fn: () => Promise<T>): Promise<T> {
  const run = () => {
    throwIfAborted(io);
    return fn();
  };
  const next = mutating.then(run, run);
  mutating = next.catch(() => {});
  return next;
}

/**
 * Run an operation with a collecting reporter. Handlers never throw: errors
 * come back as `isError: true` with the progress so far plus the message
 * (which includes compose's stderr tail on compose failures). The request's
 * abort signal cancels running compose commands.
 */
async function runTool(
  extra: Extra | undefined,
  fn: (reporter: CollectingReporter, io: CoreIo) => Promise<ToolOutcome | void>,
): Promise<ToolResult> {
  const progress = progressSender(extra);
  const reporter = new CollectingReporter((line) => progress.note(line));
  // Compose output is captured, never streamed: stdout is the JSON-RPC channel.
  const io: CoreIo = { live: false, signal: extra?.signal, onOutput: (line) => progress.note(line) };
  try {
    const outcome = (await fn(reporter, io)) ?? {};
    const result = text(reporter.text(), ...(outcome.extra ?? []));
    if (result.content.length === 0) result.content.push({ type: "text", text: "Done." });
    return outcome.isError ? { ...result, isError: true } : result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ...text(reporter.text(), `Error: ${msg}`), isError: true };
  } finally {
    progress.stop();
  }
}

/** One worktree: its index, or its branch name, directory name or path. */
const worktreeRef = () =>
  z.union([z.number().int(), z.string()], {
    error: "expected a worktree index (an integer) or a branch name, directory name or path (a string)",
  });

const worktreesSchema = z
  .array(worktreeRef())
  .optional()
  .describe(
    'Worktrees to act on: indices, branch names, directory names or paths (as shown by wtc_list), or "." for the worktree the server runs in. Omit for the worktree the server runs in; when it runs in the main checkout, omitting means every worktree.',
  );

const allSchema = z
  .boolean()
  .optional()
  .describe("Act on every worktree, even when the server runs inside one. Default: false.");

const worktreeSchema = worktreeRef()
  .optional()
  .describe(
    "Worktree whose stack to use: index, branch name, directory name or path. Omit for the worktree the server runs in.",
  );

const servicesSchema = z
  .array(z.string())
  .optional()
  .describe(
    "Bring up only these compose services (and what they depend on) instead of the whole stack. Remembered for the worktree: later starts and restarts use the same ones until allServices is set.",
  );

const INSTRUCTIONS = [
  "worktree-compose (wtc) gives each git worktree its own Docker Compose stack: its own host ports, containers, networks and volumes.",
  "Called from inside a worktree, the tools act on that worktree's stack unless told otherwise.",
  "Typical loop: wtc_start (returns when the stack is ready, with its ports), wtc_list for URLs and per-service state, wtc_exec to run commands in a service container, wtc_logs when something fails, wtc_down when the stack is no longer needed.",
  "Use wtc_exec and wtc_logs rather than `docker exec <name>` or a plain `docker compose`: container names from the project's scripts (web, db…) belong to the main checkout's stack, not this worktree's.",
  "Ports differ per worktree: read them from wtc_start or wtc_list, never assume the compose file's defaults.",
  "wtc_clean ends every worktree's stack and deletes all their volumes; to remove one stack use wtc_down.",
].join(" ");

const envFileSchema = z
  .string()
  .optional()
  .describe(
    'Env filename to copy and inject, e.g. ".env.development". Omit to use the configured "envFile" (.wtcrc.json / package.json#wtc), else ".env".',
  );

const workspacesSchema = z
  .array(z.string())
  .optional()
  .describe("Monorepo workspaces (by package name, directory, or path) that also get env injected.");

const buildSchema = z
  .boolean()
  .optional()
  .describe("Rebuild images (docker compose up --build). Default: true.");

const startOptions = {
  indices: worktreesSchema,
  all: allSchema,
  envFile: envFileSchema,
  workspaces: workspacesSchema,
  build: buildSchema,
  services: servicesSchema,
  allServices: z
    .boolean()
    .optional()
    .describe("Bring up every service again, forgetting a remembered services selection. Default: false."),
  wait: z
    .boolean()
    .optional()
    .describe(
      "Return only once every service is running and healthy (or finished with exit code 0). When one fails or the time is up, the result is an error naming the services with their last log lines. Default: true.",
    ),
  waitTimeoutSeconds: z
    .number()
    .positive()
    .optional()
    .describe("How long wait gives a stack, in seconds. Default: 300."),
  seed: z
    .boolean()
    .optional()
    .describe(
      'Copy the main checkout stack\'s named volumes (database, caches) into a stack that has none yet, so it starts with data. Default: the "seedVolumes" config.',
    ),
};

type StartArgs = {
  indices?: (number | string)[];
  all?: boolean;
  envFile?: string;
  workspaces?: string[];
  build?: boolean;
  services?: string[];
  allServices?: boolean;
  wait?: boolean;
  waitTimeoutSeconds?: number;
  seed?: boolean;
};

function startArgs(args: StartArgs) {
  return {
    worktrees: args.indices,
    all: args.all,
    envFile: args.envFile,
    workspaces: args.workspaces,
    build: args.build,
    services: args.services,
    allServices: args.allServices,
    // An agent asks for a stack to use it: by default it gets one that is ready, or the reason it is not.
    wait: args.wait !== false,
    waitTimeoutSeconds: args.waitTimeoutSeconds,
    seed: args.seed,
  };
}

export function createMcpServer(): McpServer {
  const server = new McpServer(
    {
      name: "worktree-compose",
      version: VERSION,
    },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "wtc_start",
    {
      title: "Start worktree stacks",
      description:
        "Start the Docker Compose stack of a worktree (the one the server runs in, unless others are named) and return when it is ready. Gives the stack its own host ports (kept across restarts), copies the untracked files it needs from the main checkout (env files, bind-mounted certificates), points localhost:<port> env values at its own ports, remaps hardcoded host ports, container_name and fixed subnets through a generated compose override (tracked files are never changed), and runs compose up -d. The last content item is JSON: the started stacks with their ports. On failure the error names the services that are not ready, with their last log lines. Sends progress notifications when the request carries a progressToken; cancelling the request stops compose.",
      inputSchema: startOptions,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args: StartArgs, extra) =>
      runTool(extra, (reporter, io) =>
        exclusive(io, async () => {
          const result = await startWorktrees(startArgs(args), reporter, io);
          return { extra: [JSON.stringify(result.started, null, 2)] };
        }),
      ),
  );

  server.registerTool(
    "wtc_stop",
    {
      title: "Stop worktree stacks",
      description:
        "Stop the containers of a worktree's stack (compose stop). Containers, networks and volumes are kept; wtc_start resumes them. To remove a stack and its volumes, use wtc_down.",
      inputSchema: { indices: worktreesSchema, all: allSchema },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ indices, all }, extra) =>
      runTool(extra, (reporter, io) =>
        exclusive(io, async () => {
          const result = await stopWorktrees({ worktrees: indices, all }, reporter, io);
          return { isError: result.failures > 0 };
        }),
      ),
  );

  server.registerTool(
    "wtc_restart",
    {
      title: "Restart worktree stacks",
      description:
        "Restart a worktree's stack (compose stop, then everything wtc_start does with compose up -d, which recreates changed services and keeps their volumes) and return when it is ready. Use after changing the compose file, a Dockerfile, env values or config.",
      inputSchema: startOptions,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args: StartArgs, extra) =>
      runTool(extra, (reporter, io) =>
        exclusive(io, async () => {
          const result = await restartWorktrees(startArgs(args), reporter, io);
          return { extra: [JSON.stringify(result.started, null, 2)] };
        }),
      ),
  );

  server.registerTool(
    "wtc_down",
    {
      title: "Remove worktree stacks",
      description:
        "Remove a worktree's stack: its containers, networks and volumes (compose down -v), so its data is deleted. The worktree, its index and its ports stay; wtc_start brings up a fresh stack. Acts on the worktree the server runs in unless others are named; from the main checkout the worktrees must be named or all set. Other worktrees' stacks are not touched (wtc_clean removes every stack).",
      inputSchema: {
        indices: worktreesSchema,
        all: z.boolean().optional().describe("Remove every worktree's stack. Default: false."),
        keepVolumes: z
          .boolean()
          .optional()
          .describe("Keep the stack's named volumes (its data); only containers and networks go. Default: false."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ indices, all, keepVolumes }, extra) =>
      runTool(extra, (reporter, io) =>
        exclusive(io, async () => {
          const result = await downWorktrees({ worktrees: indices, all, keepVolumes }, reporter, io);
          return { isError: result.failures > 0 };
        }),
      ),
  );

  server.registerTool(
    "wtc_list",
    {
      title: "List worktrees",
      description:
        "List worktrees with index, branch, path, compose project, status (up/partial/exited/down/?), health (healthy/starting/unhealthy), running/total containers, URL, ports, and services: every service with its state, health, exit code and host ports with URLs. The first content item is the JSON array (same as `wtc list --json`); warnings follow as separate items. Rows with orphan=true are removed worktrees whose stack or record remains (clean up with wtc_prune); rows with unavailable set (\"missing\": a locked worktree whose directory is missing, e.g. an unmounted drive; \"main\": it became the main checkout) still exist and are left alone by wtc_prune and wtc_clean. Read-only: never writes wtc's registry.",
      inputSchema: {
        indices: z
          .array(worktreeRef())
          .optional()
          .describe('Only these worktrees: indices, branch names, directory names, paths, or "." for the one the server runs in. Omit for all.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ indices }, extra) =>
      runTool(extra, async () => {
        const result = listWorktrees({ live: false }, { worktrees: indices });
        return {
          extra: [
            JSON.stringify(result.rows, null, 2),
            ...result.warnings.map((w) => `⚠ ${w}`),
            ...(result.isolationWarnings.length > 0
              ? [`⚠ ${result.isolationWarnings.length} isolation warning(s) — run wtc_doctor`]
              : []),
          ],
        };
      }),
  );

  server.registerTool(
    "wtc_exec",
    {
      title: "Run a command in a service",
      description:
        "Run a command in a running service container of a worktree's stack (compose exec, no TTY) and return its exit code and the end of its output. Use it for tests, migrations, consoles and one-off scripts: it always reaches this worktree's container, whereas `docker exec <name>` from the project's scripts reaches the main checkout's. A non-zero exit code comes back as an error with the output.",
      inputSchema: {
        service: z.string().describe("Compose service to run the command in (see wtc_list)."),
        command: z
          .array(z.string())
          .min(1)
          .describe('The command and its arguments, one per item, e.g. ["bin/rspec", "spec/models/user_spec.rb"]. No shell: use ["sh", "-c", "…"] for pipes or &&.'),
        worktree: worktreeSchema,
        timeoutSeconds: z.number().positive().optional().describe("Stop the command after this many seconds. Default: 600."),
      },
      // The command is the caller's: it can drop a database, delete files or reach the network.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ service, command, worktree, timeoutSeconds }, extra) =>
      runTool(extra, async (_reporter, io) => {
        const call = resolveStackCall(worktree, io);
        const result = await runCaptured(call, execArgs(service, command, false), {
          signal: io.signal,
          timeoutMs: (timeoutSeconds ?? 600) * 1000,
          maxLines: 300,
        });
        return {
          extra: [
            `${call.worktree.project} ${service}: exit code ${result.exitCode}${result.truncated ? " (output cut to its end)" : ""}`,
            result.output || "(no output)",
          ],
          isError: result.exitCode !== 0,
        };
      }),
  );

  server.registerTool(
    "wtc_logs",
    {
      title: "Read a stack's logs",
      description:
        "The last log lines of a worktree stack's services (compose logs). Use it to see why a service is unhealthy, exited, or answers with an error.",
      inputSchema: {
        services: z.array(z.string()).optional().describe("Services to read. Omit for all."),
        worktree: worktreeSchema,
        tail: z.number().int().min(1).max(2000).optional().describe("Lines from the end of each service's log. Default: 100."),
        since: z.string().optional().describe('Only lines newer than this, e.g. "10m" or "2h".'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ services, worktree, tail, since }, extra) =>
      runTool(extra, async (_reporter, io) => {
        const call = resolveStackCall(worktree, io, { readOnly: true });
        const lines = tail ?? 100;
        const result = await runCaptured(call, logsArgs({ services, tail: lines, since }), {
          signal: io.signal,
          timeoutMs: 60_000,
          maxLines: Math.max(lines * Math.max(services?.length ?? 4, 1), 200),
        });
        return {
          extra: [result.output || "(no log lines)"],
          isError: result.exitCode !== 0,
        };
      }),
  );

  server.registerTool(
    "wtc_promote",
    {
      title: "Promote worktree changes",
      description:
        "Copy changed files (committed, staged, unstaged, untracked) from a worktree into the checkout the server runs in, as uncommitted changes; files the worktree deleted are deleted there. Aborts if any of those files has local changes there, or was also changed (committed) on that branch since the worktree branched — unless force is set.",
      inputSchema: {
        index: worktreeRef()
          .describe("Worktree to promote: index, branch name, or directory name."),
        force: z
          .boolean()
          .optional()
          .describe(
            "Also overwrite files the target branch changed since the worktree branched (reverting those commits). Default: false.",
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ index, force }, extra) =>
      runTool(extra, (reporter, io) =>
        exclusive(io, async () => {
          await promoteWorktree({ worktree: index, force }, reporter, io);
        }),
      ),
  );

  server.registerTool(
    "wtc_clean",
    {
      title: "Clean up all worktree stacks",
      description:
        "Ends the session for EVERY worktree, not only the current one (to remove one stack use wtc_down): tear down every worktree stack (down -v: deletes their volumes), remove worktrees that hold no work of their own (no uncommitted changes, no commits on a detached HEAD, no unpushed submodule commits; never the current one or the main checkout), remove leftover containers/networks/volumes of stacks this checkout owns, and prune. Stacks merely named like this repo's (e.g. another clone with the same directory name) are listed, never removed. Returns isError when a teardown or removal failed. Use dryRun first to preview.",
      inputSchema: {
        force: z
          .boolean()
          .optional()
          .describe("Also remove worktrees with uncommitted or unreachable work, and locked ones. Default: false."),
        keepWorktrees: z
          .boolean()
          .optional()
          .describe("Tear down stacks (deleting their volumes) but keep every worktree. Default: false."),
        dryRun: z
          .boolean()
          .optional()
          .describe("Only report what would happen; changes nothing (not even wtc's registry). Default: false."),
        sweep: z
          .boolean()
          .optional()
          .describe(
            "Also remove <repo>-wt-N-* stacks whose worktree directory no longer exists (e.g. left by wtc 0.2), judged from their containers: volumes or networks with no container left are listed, never removed. Never a stack whose directory exists. Default: false.",
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ force, keepWorktrees, dryRun, sweep }, extra) =>
      runTool(extra, (reporter, io) =>
        exclusive(io, async () => {
          const result = await clean({ force, keepWorktrees, dryRun, sweep }, reporter, io);
          return { isError: result.failures > 0 };
        }),
      ),
  );

  server.registerTool(
    "wtc_prune",
    {
      title: "Prune removed worktrees",
      description:
        "Tear down (down -v) and forget the stacks of worktrees that were deleted with git worktree remove or rm -rf. Live worktrees are not touched. Returns isError when a teardown failed.",
      inputSchema: {
        dryRun: z
          .boolean()
          .optional()
          .describe("Only report what would happen; changes nothing (not even wtc's registry). Default: false."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ dryRun }, extra) =>
      runTool(extra, (reporter, io) =>
        exclusive(io, async () => {
          const result = await prune({ dryRun }, reporter, io);
          return { isError: result.failures > 0 };
        }),
      ),
  );

  server.registerTool(
    "wtc_doctor",
    {
      title: "Diagnose setup",
      description:
        "Check git, compose file, config, compose engine and daemon, port isolation, what is remapped at runtime, isolation-breaking settings (shared volumes/networks/host paths, host ports written into a service's environment), the untracked files copied into worktrees, missing worktrees, orphaned stacks, and busy ports. Returns JSON.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (_args, extra) =>
      runTool(extra, async () => {
        const result = await doctor({ live: false });
        return { extra: [JSON.stringify(result, null, 2)] };
      }),
  );

  return server;
}

export async function startMcpServer(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
