import fs from "node:fs";
import path from "node:path";
import { buildContext, getEnvTargets } from "../context.js";
import { samePath } from "../git/worktree.js";
import { recordEnvFiles, recordServices } from "../state/registry.js";
import { portLabel, portsByLabel } from "../ports/allocate.js";
import { cachedPortProbe, isPortBusy } from "../ports/probe.js";
import { inheritedComposeFileNames, overridePath, removeOverride } from "../compose/override.js";
import { listContainers } from "../compose/status.js";
import { syncWorktreeFiles } from "../sync/files.js";
import { excludeFromGit, injectEnvTargets, syncEnvFiles } from "../sync/envsync.js";
import { implicitScopeNote, selectScope } from "../selectors.js";
import {
  assignStackPorts,
  composeEnv,
  composeRun,
  NO_WORKTREES_HINT,
  prepareStack,
  reportContextWarnings,
  resetStackView,
  stackAllocations,
  stackRemap,
  stackView,
  throwIfAborted,
  withContext,
} from "./compose.js";
import { describeService, diagnoseStack, serviceClosure, serviceLogTails, waitForStack } from "./health.js";
import { linkSharedServices, sharedExtras } from "./shared.js";
import { seedVolumes } from "./seed.js";
import type { EnvCliOptions, WtcContext } from "../context.js";
import type { OverrideExtras } from "../compose/override.js";
import type { PsContainer } from "../compose/status.js";
import type { WorktreeSelector } from "../selectors.js";
import type { ResolvedWorktree } from "../state/registry.js";
import type { EnvSyncResult } from "../sync/envsync.js";
import type { Reporter } from "../utils/log.js";
import type { StackView } from "./compose.js";
import type { CoreIo } from "./types.js";

/** How long `--wait` waits for a stack unless told otherwise. */
export const DEFAULT_WAIT_SECONDS = 300;

export interface StartOptions extends EnvCliOptions {
  /** Worktrees to start (index, branch, dir name, path, "."); none: the current one, or all from the main checkout. */
  worktrees?: WorktreeSelector[];
  /** Every worktree, even when run from inside one. */
  all?: boolean;
  /** Pass `--build` to `compose up` (default true). */
  build?: boolean;
  /**
   * Pass `--remove-orphans` to `compose up` (restart): containers of
   * services the compose file no longer declares would otherwise keep
   * running — and holding their ports — after the restart.
   */
  removeOrphans?: boolean;
  /**
   * Services to bring up (with what they depend on) instead of all of
   * them. Remembered per worktree: the next start or restart without this
   * option uses the same ones.
   */
  services?: string[];
  /** Bring up every service again, forgetting a remembered selection. */
  allServices?: boolean;
  /** Return only once every service is running and healthy (or has finished cleanly). */
  wait?: boolean;
  /** Seconds `wait` gives the stack (default 300). */
  waitTimeoutSeconds?: number;
  /** Copy the main checkout stack's volumes into a stack that has none yet (overrides `seedVolumes`). */
  seed?: boolean;
}

export interface StartedWorktree {
  index: number;
  branch: string;
  path: string;
  project: string;
  ports: Record<string, number>;
  /** Services the start was limited to (absent: all of them). */
  services?: string[];
  /** With `wait`: every service is ready. */
  ready?: boolean;
}

export interface StartResult {
  started: StartedWorktree[];
}

/** The services a start brings up: this run's, else the ones remembered for the worktree, else the config's. */
function servicesFor(
  options: StartOptions,
  ctx: WtcContext,
  wt: ResolvedWorktree,
  view: StackView,
): string[] | null {
  if (options.allServices) return null;
  const asked = options.services?.length ? options.services : null;
  const chosen = asked ?? wt.services ?? ctx.config.services ?? null;
  if (!chosen || chosen.length === 0) return null;
  const declared = new Set(view.composeFile.services.map((s) => s.name));
  const unknown = chosen.filter((s) => !declared.has(s));
  if (unknown.length > 0) {
    // A remembered or configured name the branch's compose file no longer has is dropped, not fatal.
    if (!asked) {
      const remaining = chosen.filter((s) => declared.has(s));
      return remaining.length > 0 ? remaining : null;
    }
    throw new Error(
      `Unknown service${unknown.length === 1 ? "" : "s"} ${unknown.map((s) => `"${s}"`).join(", ")}. ` +
        `Services: ${[...declared].sort().join(", ") || "(none)"}.`,
    );
  }
  const shared = chosen.filter((s) => ctx.sharedServices.has(s));
  if (asked && shared.length > 0) {
    throw new Error(
      `${shared.map((s) => `"${s}"`).join(", ")} ${shared.length === 1 ? "is a shared service" : "are shared services"}: ` +
        `worktree stacks use the main checkout's instance, so start it there (docker compose up -d ${shared.join(" ")}).`,
    );
  }
  return chosen.filter((s) => !ctx.sharedServices.has(s));
}

/** Env files a service reads on top of a tracked env file wtc could not write to (its `.local` sibling). */
function sidecarEnvFiles(
  ctx: WtcContext,
  wtPath: string,
  view: StackView,
  env: EnvSyncResult,
): NonNullable<OverrideExtras["envFiles"]> {
  const out: NonNullable<OverrideExtras["envFiles"]> = {};
  if (env.sidecars.size === 0) return out;
  // The view's paths are the main checkout's, unless the worktree's own compose file was read.
  const viewRoot = view.own ? wtPath : ctx.repoRoot;
  for (const svc of view.composeFile.services) {
    const baseDir = svc.baseDir ?? path.dirname(svc.sourcePath);
    const extra: string[] = [];
    for (const entry of svc.envFile ?? []) {
      if (entry.includes("$")) continue;
      const inWorktree = path.join(wtPath, path.relative(viewRoot, path.resolve(baseDir, entry)));
      const sidecar = env.sidecars.get(inWorktree);
      if (sidecar) extra.push(sidecar);
    }
    if (extra.length > 0) out[svc.name] = extra;
  }
  return out;
}

/**
 * Sync infra files, settle the stack's ports, bring its env files up to
 * date, and run `compose up -d` for each selected worktree (with the
 * stack's runtime override when hardcoded settings are remapped). Stops at
 * the first failure, saying which services failed and what they logged.
 */
export async function startWorktrees(
  options: StartOptions,
  reporter: Reporter,
  io: CoreIo,
): Promise<StartResult> {
  const ctx = buildContext(options, { cwd: io.cwd, probeStacks: true, requireMainFor: "start worktree stacks" });
  reportContextWarnings(ctx, reporter, { isolation: true });

  if (ctx.worktrees.length === 0) {
    reporter.warn(NO_WORKTREES_HINT);
    return { started: [] };
  }

  const scope = selectScope(ctx.worktrees, options.worktrees, ctx.cwd, options.all);
  if (scope.implicit) reporter.info(implicitScopeNote(scope.implicit));
  const targets = scope.targets;
  const envTargets = getEnvTargets(ctx);
  const engine = ctx.getEngine();
  const build = options.build !== false;
  const started: StartedWorktree[] = [];
  const probe = cachedPortProbe(io.portProbe ?? isPortBusy);
  const worktreeProjects = new Set(
    [...ctx.worktrees, ...ctx.orphans, ...ctx.unavailable].map((w) => w.project),
  );
  const mainDirs = [...new Set([ctx.repoRoot, path.dirname(ctx.composeFile.composePath)])];
  const seed = options.seed === false ? false : options.seed === true ? true : (ctx.config.seedVolumes ?? false);

  for (const wt of targets) {
    throwIfAborted(io);
    // Never treat the env/config source as a worktree, and never recreate a
    // missing checkout just to run compose in it.
    if (samePath(wt.path, ctx.repoRoot)) {
      throw new Error(
        `Worktree ${wt.index} (${wt.branch}) is the main checkout (${ctx.repoRoot}); wtc does not start it as a worktree.`,
      );
    }
    if (!fs.existsSync(path.join(wt.path, ".git"))) {
      throw new Error(
        `Worktree ${wt.index} (${wt.branch}) is missing on disk (${wt.path}). Remount it, or run 'git worktree prune' and 'wtc prune'.`,
      );
    }

    const target = { project: wt.project, index: wt.index, dir: wt.path };
    // Fail on an unallocatable port before writing anything into the worktree.
    stackAllocations(ctx, target, stackRemap(ctx, wt.path, wt.project).targets);

    reporter.header(`Worktree ${wt.index}: ${wt.branch}`);
    reporter.info(`Path:    ${wt.path}`);
    reporter.info(`Project: ${wt.project}`);

    const synced = syncWorktreeFiles(ctx.repoRoot, wt.path, ctx.composeFile, ctx.config.sync);
    // Skipped sync entries were already reported with the context warnings.
    for (const w of synced.warnings) if (!ctx.warnings.includes(w)) reporter.warn(w);
    reporter.success("Synced infrastructure files");
    if (synced.copied.length > 0) {
      reporter.info(`Copied untracked files the stack needs from the main checkout: ${synced.copied.join(", ")}`);
    }
    for (const rel of synced.data) {
      reporter.info(
        `${rel} is bind-mounted, untracked, and holds a service's data: not copied, so this stack starts with its own. Add "${rel}" to "sync" in .wtcrc.json to copy the main checkout's.`,
      );
    }
    for (const rel of synced.tooLarge) {
      reporter.warn(
        `${rel}/ is bind-mounted but untracked, and too large to copy unasked: this stack starts with an empty one. Add "${rel}" to "sync" in .wtcrc.json to copy it.`,
      );
    }

    // After the sync: the worktree's compose file or its own compose override may be a synced file.
    resetStackView(ctx, wt.path);
    const view = stackView(ctx, wt.path);
    if (view.own) reporter.info("Compose file: this worktree's own (it differs from the main checkout's)");
    const services = servicesFor(options, ctx, wt, view);

    const assigned = await assignStackPorts(ctx, target, probe, io.portProbe ?? isPortBusy);
    for (const m of assigned.moved) {
      reporter.info(`Port ${m.label} moved from ${m.from} to ${m.to}: ${m.from} is in use by something else.`);
    }
    const ports = stackAllocations(ctx, target, stackRemap(ctx, wt.path, wt.project, view).targets, {
      view,
      blocked: assigned.blocked,
    }).allocations;

    const envInput = {
      repoRoot: ctx.repoRoot,
      wtPath: wt.path,
      commonDir: ctx.repo.commonDir,
      targets: envTargets,
      allocations: ports,
      rewritePorts: ctx.config.rewriteEnvPorts !== false,
      managed: wt.envFiles,
      moved: new Map(assigned.moved.map((m) => [m.from, m.to])),
    };
    const env = syncEnvFiles(envInput);
    for (const w of env.warnings) reporter.warn(w);
    for (const n of env.notes) reporter.info(n);

    // Leaving a service out of a stack takes compose's !override tag, like remapping does.
    const canShare = ctx.sharedServices.size === 0 || ctx.canRemap();
    if (!canShare) {
      reporter.warn(
        `"shared" is ignored: ${engine.label} does not apply compose's !override tag (Docker Compose 2.24.4 or newer does), so this stack runs its own ${[...ctx.sharedServices].join(", ")}.`,
      );
    }
    const extra: OverrideExtras = {
      ...(canShare ? sharedExtras(view.composeFile, ctx.sharedServices) : {}),
      envFiles: sidecarEnvFiles(ctx, wt.path, view, env),
    };
    const stack = prepareStack(ctx, target, { write: true, blocked: assigned.blocked, extra });
    // A stale override goes, unless an inherited COMPOSE_FILE still lists it.
    const overrideFile = overridePath(ctx.repo.commonDir, wt.project);
    if (
      (stack.composeFile === null || !stack.composeFile.includes(overrideFile)) &&
      !inheritedComposeFileNames(overrideFile)
    ) {
      removeOverride(overrideFile);
    }
    for (const w of stack.warnings) reporter.warn(w);
    const allocations = stack.allocations;
    reporter.info(
      `Ports:   ${allocations.map((a) => `${portLabel(a)}=${a.port}`).join(" ") || "(none)"}`,
    );

    const injected = injectEnvTargets({ ...envInput, allocations }, env, {
      projectName: wt.project,
      composeFile: stack.composeFile,
    });
    for (const w of injected.warnings) reporter.warn(w);
    if (injected.written.length > 0) {
      reporter.success(`Injected port overrides into ${injected.written.join(", ")}`);
    }
    // Remember exactly which env files wtc wrote (before compose runs: they
    // are written even if `up` fails), so clean treats only those as wtc's
    // own changes.
    const written = [...new Set([...env.written, ...injected.written])];
    // Files of the user's in which wtc only keeps a block stay the user's: not recorded.
    const blockOnly = [...new Set([...env.blockOnly, ...injected.blockOnly])];
    recordEnvFiles(ctx.repo.commonDir, wt.path, written);
    wt.envFiles = [...new Set([...(wt.envFiles ?? []), ...written.map((f) => f.split(path.sep).join("/"))])];
    // An env file wtc wrote must not show up in `git status` (and from there, with
    // its secrets and this machine's paths, in a commit).
    const excluded = excludeFromGit(ctx.repo.commonDir, wt.path, [...written, ...blockOnly]);
    if (excluded.length > 0) {
      reporter.info(`Added ${excluded.join(", ")} to .git/info/exclude, so wtc's env files stay out of git status.`);
    }
    const rootTarget = env.destinations.find((d) => d.target.dir === "");
    if (rootTarget?.sidecar && rootTarget.target.envFileName === ".env") {
      reporter.info(
        "Plain 'docker compose' in this worktree would not see its project name (compose reads only .env, which the branch tracks): use 'wtc compose' / 'wtc exec' / 'wtc logs' here.",
      );
    }

    if (options.services?.length || options.allServices) {
      recordServices(ctx.repo.commonDir, wt.path, options.allServices ? null : services);
      wt.services = services ?? undefined;
    }
    if (services) reporter.info(`Services: ${services.join(", ")} (and what they depend on)`);
    if (extra.shared?.length) reporter.info(`Shared with the main checkout: ${extra.shared.join(", ")}`);

    // What this start brings up: with a selection, the rest of the stack is not its concern.
    const scope = serviceClosure(view.composeFile.services, services);
    const callEnv = composeEnv(wt.project, allocations, stack.composeFile, ctx.repo.commonDir, ctx.customComposeRoots);
    const call = { cwd: wt.path, env: callEnv, signal: io.signal };
    let containers: PsContainer[] = [];
    try {
      containers = ctx.stacks?.containers() ?? [];
    } catch {
      containers = [];
    }

    if (seed !== false) {
      const mounted = new Set(
        view.composeFile.services
          .filter((s) => !ctx.sharedServices.has(s.name) && (!scope || scope.has(s.name)))
          .flatMap((s) => s.volumeKeys ?? []),
      );
      const seeded = await seedVolumes({
        engine,
        project: wt.project,
        composeFile: view.composeFile,
        volumes: seed,
        mounted,
        mainDirs,
        worktreeProjects,
        containers,
        reporter,
        signal: io.signal,
      });
      for (const w of seeded.warnings) reporter.warn(w);
      if (seeded.seeded.length > 0) {
        reporter.success(`Seeded volumes from the main checkout: ${seeded.seeded.join(", ")}`);
      }
    }

    const linkShared = () => {
      const linked = linkSharedServices({
        engine,
        project: wt.project,
        composeFile: view.composeFile,
        shared: ctx.sharedServices,
        mainDirs,
        worktreeProjects,
      });
      return linked.warnings;
    };
    const up = (flags: string[]) =>
      composeRun(
        engine,
        wt.project,
        ["up", ...flags, ...(options.removeOrphans ? ["--remove-orphans"] : []), ...(services ?? [])],
        { cwd: wt.path, env: callEnv, live: io.live, signal: io.signal, onLine: io.onOutput },
      );
    try {
      if (extra.shared?.length) {
        // The stack's services must find the shared ones under their names from
        // the first moment: create the stack without starting it, connect the main
        // checkout's containers to its networks, and only then start it.
        await up(["--no-start", ...(build ? ["--build"] : [])]);
        for (const w of linkShared()) reporter.warn(w);
        await up(["-d"]);
      } else {
        await up(["-d", ...(build ? ["--build"] : [])]);
      }
    } catch (err) {
      const diagnosis = io.signal?.aborted ? "" : await diagnoseStack(engine, wt.project, call, undefined, scope);
      const failure = withContext(`Failed to start worktree ${wt.index} (${wt.branch})`, err);
      if (diagnosis) failure.message += `\n${diagnosis}`;
      throw failure;
    }

    let ready: boolean | undefined;
    if (options.wait) {
      const timeoutSeconds = options.waitTimeoutSeconds ?? DEFAULT_WAIT_SECONDS;
      const state = await waitForStack(engine, wt.project, {
        timeoutMs: timeoutSeconds * 1000,
        signal: io.signal,
        onProgress: (message) => reporter.info(message),
        list: () => listContainers(engine),
        only: scope,
      });
      if (!state.ready) {
        const troubled = [...state.failed, ...state.pending];
        const logs = await serviceLogTails(engine, wt.project, troubled.map((s) => s.service), call);
        throw new Error(
          `Worktree ${wt.index} (${wt.branch}) started, but is not ready` +
            (state.timedOut ? ` after ${timeoutSeconds}s` : "") +
            `: ${troubled.map(describeService).join(", ") || "no containers"}.` +
            (logs ? `\n${logs}` : ""),
        );
      }
      ready = true;
      reporter.success(`Worktree ${wt.index} is ready`);
    } else {
      reporter.success(`Worktree ${wt.index} started`);
    }

    started.push({
      index: wt.index,
      branch: wt.branch,
      path: wt.path,
      project: wt.project,
      ports: portsByLabel(allocations),
      ...(services ? { services } : {}),
      ...(ready !== undefined ? { ready } : {}),
    });
  }

  return { started };
}
