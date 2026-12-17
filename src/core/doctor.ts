import path from "node:path";
import { buildContext, hostPorts, resolveConfig, sharedServices } from "../context.js";
import { neededUntrackedFiles } from "../sync/files.js";
import { loadConfigWithSource } from "../config.js";
import { resolveComposeRoots } from "../compose/detect.js";
import { parseComposeFiles } from "../compose/parse.js";
import { daemonCheckArgs, daemonHint, dockerEndpoint, resolveEngine } from "../compose/engine.js";
import { createStackProbe } from "../compose/status.js";
import {
  composeIsolationWarnings,
  hostPortsInEnvironment,
  rawPortWarnings,
  remapNotes,
  sharedHostPaths,
} from "../compose/isolation.js";
import { decideRemap } from "../compose/override.js";
import { extractPortMappings } from "../ports/extract.js";
import { portLabel } from "../ports/allocate.js";
import { isPortBusy } from "../ports/probe.js";
import { declaredServices, stackAllocations, stackRemap } from "./compose.js";
import { judgeStack } from "./health.js";
import { DEFAULT_ENV_FILE, findEnvSource } from "../sync/env.js";
import { getRepoInfo } from "../git/repo.js";
import { ENGINE_PROBE_TIMEOUT_MS, runSafe } from "../utils/exec.js";
import type { ComposeEngine } from "../compose/engine.js";
import type { ComposeFile } from "../compose/types.js";
import type { WtcConfig } from "../config.js";
import type { CoreIo } from "./types.js";

export { isPortBusy };

export type CheckStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  status: CheckStatus;
  title: string;
  detail?: string;
  hint?: string;
}

export interface DoctorResult {
  /** False when any check failed. */
  ok: boolean;
  checks: DoctorCheck[];
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function versionLine(output: string | null): string | undefined {
  if (!output) return undefined;
  const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /version/i.test(l)) ?? lines[0];
}

/**
 * Diagnose the setup: git, repo layout, compose file, config, compose
 * engine and daemon, port isolation (including what is remapped at
 * runtime), isolation-breaking compose settings, worktree/registry health,
 * and host ports already taken for stopped stacks. Each check is
 * independent so one failure never hides the others.
 */
export async function doctor(io: CoreIo): Promise<DoctorResult> {
  const checks: DoctorCheck[] = [];
  const add = (c: DoctorCheck) => checks.push(c);
  const finish = (): DoctorResult => ({ ok: !checks.some((c) => c.status === "fail"), checks });
  const cwd = path.resolve(io.cwd ?? process.cwd());

  // git + repository layout
  const gitVersion = runSafe("git", ["--version"]);
  if (!gitVersion) {
    add({ status: "fail", title: "git not found", hint: "Install git (2.31+ recommended)." });
    return finish();
  }
  add({ status: "ok", title: gitVersion });

  let repo;
  try {
    repo = getRepoInfo(cwd);
  } catch (err) {
    add({ status: "fail", title: "Not inside a git repository", detail: message(err), hint: "Run wtc from your project." });
    return finish();
  }
  add({
    status: "ok",
    title: repo.mainRootIsFallback
      ? `Repository "${repo.repoName}"${repo.bare ? " (bare)" : ""}: main checkout unknown, reading files from ${repo.currentRoot}`
      : repo.bare
        ? `Repository "${repo.repoName}" (bare; main checkout ${repo.mainRoot})`
        : `Repository "${repo.repoName}" (main worktree ${repo.mainRoot})`,
    detail:
      repo.currentRoot !== repo.mainRoot && !repo.mainRootIsFallback
        ? `Running from linked worktree ${repo.currentRoot}; compose, config and env files are read from ${repo.mainRoot}.`
        : undefined,
  });
  for (const w of repo.warnings) add({ status: "warn", title: w });

  // config
  let config: WtcConfig | null = null;
  try {
    const loaded = loadConfigWithSource(repo.mainRoot);
    config = resolveConfig(loaded.config, {});
    add({
      status: "ok",
      title: loaded.source ? `Config: ${path.relative(repo.mainRoot, loaded.source) || loaded.source}` : "No config (zero-config defaults)",
    });
  } catch (err) {
    add({ status: "fail", title: "Invalid wtc config", detail: message(err), hint: "Fix .wtcrc.json (or package.json#wtc)." });
  }

  // compose file
  let composeFile: ComposeFile | null = null;
  let roots: string[] = [];
  /** Compose files compose would not find by itself, as the config names them (see the context). */
  let customRoots: string[] = [];
  try {
    const resolved = resolveComposeRoots(repo.mainRoot, config?.composeFile);
    roots = resolved.files;
    if (resolved.custom) customRoots = roots.map((f) => path.relative(repo.mainRoot, f));
    if (resolved.note) add({ status: "ok", title: resolved.note });
  } catch (err) {
    add({ status: "fail", title: "Could not locate the compose file", detail: message(err) });
  }
  const composePath = roots[0] ?? null;
  if (!composePath) {
    if (!checks.some((c) => c.title === "Could not locate the compose file")) {
      add({
        status: "fail",
        title: "No compose file found",
        detail: `Looked in ${repo.mainRoot}`,
        hint: 'Add compose.yaml (or docker-compose.yml) to the main worktree, or set "composeFile" in .wtcrc.json to where yours is.',
      });
    }
  } else {
    const name = roots.map((f) => path.relative(repo.mainRoot, f)).join(" + ");
    try {
      composeFile = parseComposeFiles(roots);
      const includes = composeFile.sourceFiles.length - roots.length;
      add({
        status: "ok",
        title: `${name}: ${composeFile.services.length} service(s)` +
          (includes > 0 ? `, ${includes} included file(s)` : ""),
        detail: includes > 0
          ? composeFile.sourceFiles
              .filter((f) => !composeFile!.rootFiles?.includes(f) && f !== composeFile!.sourceFiles[0])
              .map((f) => path.relative(repo.mainRoot, f))
              .join(", ")
          : undefined,
      });
    } catch (err) {
      add({ status: "fail", title: `Could not parse ${name}`, detail: message(err) });
    }
  }

  // compose engine + daemon
  let engine: ComposeEngine | null = null;
  let composeWorks = false;
  try {
    engine = resolveEngine(config ?? {});
    const output = runSafe(engine.compose[0], [...engine.compose.slice(1), "version"], {
      timeoutMs: ENGINE_PROBE_TIMEOUT_MS,
    });
    composeWorks = output !== null;
    const source = process.env.WTC_COMPOSE_COMMAND?.trim()
      ? "WTC_COMPOSE_COMMAND"
      : config?.composeCommand !== undefined
        ? `"composeCommand" config`
        : null;
    add(
      composeWorks
        ? { status: "ok", title: `Compose engine: ${engine.label}`, detail: versionLine(output) }
        : {
            status: "fail",
            title: `Compose engine not working: ${engine.label}`,
            detail: `'${engine.label} version' failed (${source ? `set by ${source}` : "auto-detected"}).`,
            hint: source
              ? `Check ${source}: the command must exist and support 'version'.`
              : "Install Docker with Compose v2, or Podman — or set WTC_COMPOSE_COMMAND.",
          },
    );
  } catch (err) {
    add({ status: "fail", title: "No compose engine", detail: message(err) });
  }
  let daemonUp = false;
  if (engine) {
    const [file, args] = daemonCheckArgs(engine);
    daemonUp = runSafe(file, args, { timeoutMs: ENGINE_PROBE_TIMEOUT_MS }) !== null;
    if (daemonUp) {
      add({ status: "ok", title: `${engine.cli} daemon reachable` });
    } else {
      // Only asked when it matters: which engine to start depends on the context and its socket.
      const endpoint = dockerEndpoint(engine);
      add({
        status: "fail",
        title: `${engine.cli} daemon not reachable`,
        detail: endpoint
          ? `Docker context: ${endpoint.context}` +
            (endpoint.missing
              ? " (does not exist)"
              : endpoint.problem
                ? ` (${endpoint.problem})`
                : endpoint.host
                  ? ` (${endpoint.host})`
                  : "")
          : undefined,
        hint: daemonHint(engine.cli, endpoint),
      });
    }
  }

  if (!composeFile) return finish();

  // ports and isolation
  const shared = sharedServices(config ?? {}, composeFile);
  const mappings = [
    ...extractPortMappings(composeFile.services).filter((m) => !shared.has(m.serviceName)),
    ...hostPorts(config ?? {}),
  ];
  const remap = decideRemap({
    composeFile,
    mappings,
    mainRoot: repo.mainRoot,
    commonDir: repo.commonDir,
    composeRoots: customRoots,
    envFiles: [
      findEnvSource(repo.mainRoot, { dir: "", label: "root", envFileName: config?.envFile ?? DEFAULT_ENV_FILE }),
      path.join(repo.mainRoot, DEFAULT_ENV_FILE),
    ],
    envOverrides: config?.envOverrides,
    engine: () => {
      if (!engine || !composeWorks) throw new Error("no working compose engine");
      return engine;
    },
  });
  const remapped = remap.targets?.ports ?? [];
  const isolatable = [
    ...mappings.filter((m) => m.envVar !== null).map((m) => `${m.serviceName}:${m.envVar}`),
    ...remapped.map((m) => `${m.serviceName}:${m.defaultPort} (remapped at runtime)`),
  ];
  if (mappings.length === 0) {
    add({ status: "ok", title: "No published ports" });
  } else {
    add({
      status: "ok",
      title: `${isolatable.length} isolatable port(s)`,
      detail: isolatable.join(", ") || undefined,
    });
  }
  if (remap.targets) {
    add({
      status: "ok",
      title: "Hardcoded settings remapped at runtime (compose file unchanged)",
      detail: remapNotes(remap.targets, mappings, true).join(" "),
    });
  }
  if (remap.problem) {
    add({
      status: "warn",
      title: "Runtime remapping unavailable",
      detail: remap.problem,
      hint: "Or change the compose file as the warnings below suggest.",
    });
  }
  for (const w of remap.warnings) {
    add({ status: "warn", title: "Not remapped", detail: w });
  }
  for (const w of rawPortWarnings(mappings, remapped)) {
    add({ status: "warn", title: "Raw port mapping (not isolated)", detail: w });
  }
  const isolation = [
    ...composeIsolationWarnings(
      composeFile,
      new Set(remap.targets?.containerNames.map((c) => c.service)),
      new Set(remap.targets?.networks),
    ),
    ...sharedHostPaths(composeFile, repo.mainRoot),
  ];
  if (isolation.length === 0) {
    add({
      status: "ok",
      title: remap.targets?.containerNames.length
        ? "No shared volumes/networks (container_name is dropped at runtime)"
        : "No container_name or shared volumes/networks",
    });
  }
  for (const w of isolation) {
    add({ status: "warn", title: "Isolation", detail: w });
  }
  for (const w of hostPortsInEnvironment(composeFile, mappings)) {
    add({
      status: "warn",
      title: "Host port written into a service's environment",
      detail: w,
      hint: "A worktree stack publishes another port. Write the port as a variable in the compose file (\"${VAR:-port}:port\" and ${VAR} in the value) so each stack gets its own.",
    });
  }
  if (shared.size > 0) {
    add({
      status: "ok",
      title: `${shared.size} shared service(s): worktree stacks use the main checkout's`,
      detail: [...shared].join(", "),
      hint: "They must be running in the main checkout (docker compose up -d …).",
    });
  }

  // Untracked files the stack reads: git cannot bring them into a worktree, wtc copies them.
  const needed = neededUntrackedFiles(repo.mainRoot, composeFile);
  const copied = needed.filter((n) => !n.tooLarge && !n.data);
  if (copied.length > 0) {
    add({
      status: "ok",
      title: `${copied.length} untracked path(s) copied into each worktree`,
      detail: copied.map((n) => n.rel).join(", "),
    });
  }
  const data = needed.filter((n) => n.data);
  if (data.length > 0) {
    add({
      status: "ok",
      title: `${data.length} bind-mounted path(s) hold a service's data: each worktree starts with its own`,
      detail: data.map((n) => n.rel).join(", "),
      hint: 'To copy the main checkout\'s into each worktree anyway, list the path in "sync".',
    });
  }
  for (const n of needed.filter((x) => x.tooLarge)) {
    add({
      status: "warn",
      title: `${n.rel}/ is bind-mounted but untracked, and too large to copy unasked`,
      detail: "A worktree stack starts with an empty directory there.",
      hint: `Add "${n.rel}" to "sync" in .wtcrc.json to copy it into each worktree.`,
    });
  }

  if (!config) return finish();

  // worktrees, registry, collisions, busy ports. Read-only: a diagnosis
  // (and the readOnlyHint wtc_doctor) must not assign identities, create
  // worktree ids, or move a corrupt registry aside — it only reports.
  let ctx;
  try {
    // resolveRemap: a worktree whose compose file differs from the main checkout's is read as start reads it.
    ctx = buildContext({}, { cwd, readOnly: true, resolveRemap: composeWorks });
  } catch (err) {
    add({ status: "fail", title: "Could not load worktrees", detail: message(err) });
    return finish();
  }

  // As start sees each worktree: its own compose override counts, and a
  // port may have nowhere to move at that worktree's index.
  const withRemap = { ...ctx, remap: remap.targets };
  if (remap.targets) {
    for (const wt of [...ctx.worktrees].sort((a, b) => a.index - b.index)) {
      let notes: string[];
      try {
        const own = stackRemap(withRemap, wt.path, wt.project);
        notes = [
          ...own.warnings,
          ...stackAllocations(withRemap, { index: wt.index, dir: wt.path, project: wt.project }, own.targets).warnings,
        ];
      } catch {
        continue; // reported by the busy-port check below
      }
      for (const n of notes) add({ status: "warn", title: `Worktree ${wt.index}: not remapped`, detail: n });
    }
  }

  // Missing worktrees, registry problems, skipped sync entries.
  for (const w of ctx.warnings) {
    add({ status: "warn", title: w });
  }
  if (ctx.orphans.length > 0) {
    add({
      status: "warn",
      title: `${ctx.orphans.length} orphaned stack record(s)`,
      detail: ctx.orphans.map((o) => `${o.index}:${o.branch} (${o.project})`).join(", "),
      hint: "Their worktrees were removed. Run 'wtc prune' to stop the stacks and free the indices.",
    });
  }

  const probe = createStackProbe(daemonUp && composeWorks ? engine : null, null, ctx.repoRoot);
  const byIndex = [...ctx.worktrees].sort((a, b) => a.index - b.index);
  // Judged as `wtc list` judges it: a finished one-shot service does not make a stack partial.
  const containers = probe.containers() ?? [];
  const summary = byIndex.map((w) => {
    const { status } = judgeStack({
      project: w.project,
      state: probe.state(w.project),
      containers,
      declared: declaredServices(ctx, w.path),
      selection: w.services,
      shared: ctx.sharedServices,
      live: true,
    });
    return `${w.index}:${w.branch} (${status})`;
  });
  add({
    status: "ok",
    title: `${ctx.worktrees.length} worktree(s)`,
    detail: summary.join(", ") || undefined,
  });

  const busy: string[] = [];
  let probed = 0;
  for (const wt of byIndex) {
    // Stacks with nothing running (down, or stopped containers) hold no
    // ports themselves, so whatever listens there is something else.
    const state = probe.state(wt.project);
    if (!state || state.running > 0) continue;
    probed++;
    let allocations;
    try {
      // As start allocates them: this worktree's own compose override counts.
      allocations = stackAllocations(
        withRemap,
        { index: wt.index, dir: wt.path, project: wt.project },
        stackRemap(withRemap, wt.path, wt.project).targets,
      ).allocations;
    } catch (err) {
      add({ status: "fail", title: `Worktree ${wt.index}: cannot allocate ports`, detail: message(err) });
      continue;
    }
    for (const a of allocations) {
      if (await isPortBusy(a.port)) {
        busy.push(`worktree ${wt.index} (${wt.branch}) ${portLabel(a)}=${a.port}`);
      }
    }
  }
  if (busy.length > 0) {
    add({
      status: "ok",
      title: `${busy.length} port(s) of stopped stacks are taken by something else`,
      detail: busy.join(", "),
      hint: "The next 'wtc start' of that worktree moves them to free ports (and says so).",
    });
  } else if (probed > 0) {
    add({ status: "ok", title: `Allocated ports are free for ${probed} stopped worktree(s)` });
  }

  return finish();
}
