import { spawn } from "node:child_process";
import { buildContext } from "../context.js";
import { composeArgs, composeBin } from "../compose/engine.js";
import { CommandError, tailLines } from "../utils/exec.js";
import { selectScope, selectWorktrees } from "../selectors.js";
import { composeEnv, prepareStack } from "./compose.js";
import type { ComposeCallEnv } from "./compose.js";
import type { ComposeEngine } from "../compose/engine.js";
import type { WorktreeSelector } from "../selectors.js";
import type { ResolvedWorktree } from "../state/registry.js";
import type { CoreIo } from "./types.js";

/**
 * Compose commands on one worktree's stack — `exec`, `logs`, or anything
 * else — with the stack's project name, compose files and ports, from any
 * directory. A plain `docker compose` only reaches the right stack from
 * the worktree's root, and a `docker exec web …` copied from the project's
 * scripts reaches the main checkout's container, because worktree
 * containers are not named `web`. These always reach the worktree's own.
 */

export interface StackCall {
  engine: ComposeEngine;
  worktree: ResolvedWorktree;
  env: ComposeCallEnv;
}

/**
 * The stack a command addresses: the named worktree's, else the one the
 * command runs in. From the main checkout a worktree must be named.
 */
export function resolveStackCall(
  worktree: WorktreeSelector | undefined,
  io: CoreIo,
  opts: { readOnly?: boolean } = {},
): StackCall {
  // Reading logs changes nothing: no identity is recorded and no file written.
  const ctx = buildContext({}, { cwd: io.cwd, probeStacks: true, readOnly: opts.readOnly });
  let wt: ResolvedWorktree;
  if (worktree !== undefined && String(worktree).trim() !== "") {
    [wt] = selectWorktrees(ctx.worktrees, [worktree], ctx.cwd);
  } else {
    const scope = selectScope(ctx.worktrees, undefined, ctx.cwd);
    if (!scope.implicit) {
      throw new Error(
        `Not inside a worktree: say which stack with --worktree <index | branch | directory | path>. ` +
          `Worktrees: ${ctx.worktrees.map((w) => `${w.index}:${w.branch}`).join(", ") || "none"}.`,
      );
    }
    wt = scope.implicit;
  }
  // The compose files the stack was started with (runtime override included).
  const stack = prepareStack(
    ctx,
    { project: wt.project, index: wt.index, dir: wt.path },
    { write: false, readOnly: opts.readOnly },
  );
  return {
    engine: ctx.getEngine(),
    worktree: wt,
    env: composeEnv(wt.project, stack.allocations, stack.composeFile, ctx.repo.commonDir, ctx.customComposeRoots),
  };
}

function processEnv(env: ComposeCallEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, ...env };
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out;
}

/**
 * Run `compose -p <project> <args…>` attached to the terminal and return
 * its exit code: the command's own result, passed through as it is.
 */
export function runAttached(call: StackCall, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(composeBin(call.engine), composeArgs(call.engine, call.worktree.project, ...args), {
      cwd: call.worktree.path,
      env: processEnv(call.env),
      stdio: "inherit",
      windowsHide: true,
    });
    // Ctrl-C reaches the child through the terminal: let it finish and report its own exit code.
    const ignore = () => {};
    process.on("SIGINT", ignore);
    child.on("error", (err) => {
      process.off("SIGINT", ignore);
      reject(err);
    });
    child.on("close", (code, signal) => {
      process.off("SIGINT", ignore);
      resolve(code ?? (signal ? 130 : 1));
    });
  });
}

export interface CapturedRun {
  exitCode: number;
  /** The end of what the command printed, stdout and stderr in the order they came, bounded. */
  output: string;
  /** Output was cut: only its end is in `output`. */
  truncated: boolean;
}

const CAPTURE_BYTES = 128 * 1024;

/**
 * Run `compose -p <project> <args…>` and capture the end of its output
 * (for the MCP server, whose stdout is the protocol). A non-zero exit is a
 * result, not an error; only a command that could not run at all, timed
 * out, or was cancelled throws.
 */
export function runCaptured(
  call: StackCall,
  args: string[],
  opts: { signal?: AbortSignal; timeoutMs?: number; maxLines?: number } = {},
): Promise<CapturedRun> {
  const maxLines = opts.maxLines ?? 200;
  const file = composeBin(call.engine);
  const argv = composeArgs(call.engine, call.worktree.project, ...args);
  const command = [file, ...argv].join(" ");
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new CommandError(command, null, "", "Command cancelled"));
      return;
    }
    const child = spawn(file, argv, {
      cwd: call.worktree.path,
      env: processEnv(call.env),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let text = "";
    let truncated = false;
    const collect = (chunk: string) => {
      text += chunk;
      if (text.length > CAPTURE_BYTES * 2) {
        text = text.slice(-CAPTURE_BYTES);
        truncated = true;
      }
    };
    child.stdout?.setEncoding("utf-8");
    child.stderr?.setEncoding("utf-8");
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    let stopReason: string | null = null;
    const stop = (reason: string) => {
      if (stopReason) return;
      stopReason = reason;
      child.kill("SIGTERM");
    };
    const onAbort = () => stop("Command cancelled");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer =
      opts.timeoutMs !== undefined
        ? setTimeout(() => stop(`Command timed out after ${Math.round(opts.timeoutMs! / 1000)}s`), opts.timeoutMs)
        : null;
    const done = () => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (err) => {
      done();
      reject(new CommandError(command, null, "", err.message));
    });
    child.on("close", (code) => {
      done();
      const lines = text.trim().split("\n");
      if (lines.length > maxLines) truncated = true;
      const output = tailLines(text, maxLines);
      if (stopReason) {
        reject(new CommandError(command, null, output, stopReason));
        return;
      }
      resolve({ exitCode: code ?? 1, output, truncated });
    });
  });
}

/** A service name is a name: one that starts with `-` would be read by compose as an option. */
export function assertServiceName(service: string): void {
  if (!service || service.startsWith("-")) {
    throw new Error(`Invalid service name ${JSON.stringify(service)}: give the compose service's name (see 'wtc list').`);
  }
}

/** `exec` arguments: no TTY allocation unless the terminal is interactive. */
export function execArgs(service: string, command: string[], interactive: boolean): string[] {
  assertServiceName(service);
  return ["exec", ...(interactive ? [] : ["-T"]), service, ...command];
}

export interface LogsOptions {
  services?: string[];
  /** Lines from the end of each service's log (default 100). */
  tail?: number;
  /** Only logs newer than this (`10m`, `2h`, or a timestamp), as compose reads it. */
  since?: string;
  follow?: boolean;
}

export function logsArgs(options: LogsOptions): string[] {
  (options.services ?? []).forEach(assertServiceName);
  return [
    "logs",
    "--no-color",
    "--tail",
    String(options.tail ?? 100),
    ...(options.since ? ["--since", options.since] : []),
    ...(options.follow ? ["--follow"] : []),
    ...(options.services ?? []),
  ];
}
