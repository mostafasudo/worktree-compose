import fs from "node:fs";
import path from "node:path";
import { buildContext, HOST_PORTS_SERVICE } from "../context.js";
import { allocatableMappings, portsByLabel } from "../ports/allocate.js";
import { stackAllocations, stackRemap, stackView } from "./compose.js";
import { expectedServices, readiness, serviceClosure, stackServices } from "./health.js";
import { stackStatus } from "../compose/status.js";
import { selectWorktrees } from "../selectors.js";
import type { StackStatus } from "../compose/status.js";
import type { ComposeService } from "../compose/types.js";
import type { PortAllocation } from "../ports/types.js";
import type { WorktreeSelector } from "../selectors.js";
import type { ServiceState } from "./health.js";
import type { CoreIo } from "./types.js";

export interface ListedPort {
  /** Host port of this worktree's stack. */
  host: number;
  /** Port inside the container. */
  container: number;
  /** `http(s)://localhost:<host>`, or null for a port that evidently is not HTTP (a database's, a broker's). */
  url: string | null;
}

export interface ListedService {
  name: string;
  /**
   * `running`, `exited`, `created`, `restarting`… as the engine reports
   * it; `down` when the service has no container; `shared` when the stack
   * uses the main checkout's instance.
   */
  state: string;
  /** `healthy`, `unhealthy`, `starting`, or null without a healthcheck (or when not running). */
  health: "healthy" | "unhealthy" | "starting" | null;
  /** Exit code of a service that has exited. */
  exitCode: number | null;
  /** Host ports allocated to the service in this worktree. */
  ports: ListedPort[];
}

export interface ListRow {
  index: number;
  branch: string;
  path: string;
  project: string;
  /** up · partial · exited · down · ? (engine unavailable) */
  status: StackStatus;
  running: number | null;
  total: number | null;
  /**
   * Whether the running stack is usable: `healthy` (every service ready),
   * `starting` (some still coming up), `unhealthy` (one failed its
   * healthcheck or exited with an error); null when nothing runs.
   */
  health: "healthy" | "unhealthy" | "starting" | null;
  url: string | null;
  /**
   * Allocated host ports by variable — or by `<service>:<default port>` for
   * hardcoded ports remapped at runtime.
   */
  ports: Record<string, number>;
  /** Every service of the stack's compose file, with its state and ports. */
  services: ListedService[];
  /** The worktree is on a detached HEAD (`branch` is then "detached"). */
  detached: boolean;
  /** The worktree was removed but its registry record (and maybe its stack) remains. */
  orphan: boolean;
  /**
   * The worktree still exists but cannot be started: `missing` (locked, its
   * checkout missing on disk — an unmounted drive) or `main` (it became the
   * main checkout). Its record and stack are kept; prune never touches it.
   */
  unavailable: "missing" | "main" | null;
}

export interface ListResult {
  rows: ListRow[];
  /** Default (main checkout) ports of isolated services, remapped hardcoded ones included. */
  mainPorts: { service: string; port: number }[];
  warnings: string[];
  isolationWarnings: string[];
}

export interface ListOptions {
  /** Only these worktrees (index, branch, dir name, path, "."). */
  worktrees?: WorktreeSelector[];
}

type Context = ReturnType<typeof buildContext>;

/**
 * A stack's ports as `start` allocates them, run from `dir` (its worktree,
 * or the main checkout when the worktree is gone): read-only.
 */
function safeAllocate(ctx: Context, index: number, dir: string, project: string): PortAllocation[] {
  try {
    return stackAllocations(ctx, { index, dir, project }, stackRemap(ctx, dir, project).targets).allocations;
  } catch {
    return [];
  }
}

/** The stack's services as its compose file declares them (the main checkout's when the directory's is unreadable). */
function declaredServices(ctx: Context, dir: string): ComposeService[] {
  try {
    return stackView(ctx, dir).composeFile.services;
  } catch {
    return ctx.composeFile.services;
  }
}

/**
 * `https` when the service evidently speaks TLS on that port — its
 * healthcheck asks for `https://…:<port>`, or the port is 443 / 8443 —
 * else `http`.
 */
export function portScheme(service: ComposeService | undefined, containerPort: number): "http" | "https" {
  if (containerPort === 443 || containerPort === 8443) return "https";
  const check = service?.healthcheck ?? "";
  if (new RegExp(`https://[^\\s/"']*:${containerPort}(?!\\d)`).test(check)) return "https";
  return "http";
}

/** Container ports of services that do not speak HTTP: Postgres, MySQL, Redis, MongoDB, Kafka, AMQP, memcached, SMTP, SSH… */
const NOT_HTTP = new Set([22, 25, 465, 587, 1025, 1433, 1521, 3306, 5432, 5672, 6379, 9042, 9092, 9094, 11211, 26257, 27017]);

/** The URL a browser or an HTTP client would use for the port, or null when it is not an HTTP port. */
function portUrl(service: ComposeService | undefined, a: PortAllocation): string | null {
  if (NOT_HTTP.has(a.containerPort)) return null;
  return `${portScheme(service, a.containerPort)}://localhost:${a.port}`;
}

/** Guess the URL a human wants: a frontend-ish service, else the last port. */
export function pickUrl(allocations: PortAllocation[], services: ComposeService[] = []): string | null {
  const frontend = allocations.find(
    (a) =>
      a.serviceName.includes("frontend") ||
      a.serviceName.includes("web") ||
      a.serviceName.includes("app") ||
      a.serviceName.includes("ui"),
  );
  // Else the app the developer runs on the host (the config's `ports`), else the
  // last port that could be a web page (never a database's).
  const chosen =
    frontend ??
    allocations.find((a) => a.serviceName === HOST_PORTS_SERVICE) ??
    [...allocations].reverse().find((a) => !NOT_HTTP.has(a.containerPort));
  return chosen ? portUrl(services.find((s) => s.name === chosen.serviceName), chosen) : null;
}

function listedServices(
  declared: ComposeService[],
  shared: ReadonlySet<string>,
  allocations: PortAllocation[],
  states: ServiceState[],
): ListedService[] {
  const byName = new Map(states.map((s) => [s.service, s]));
  const names = [...new Set([...declared.map((s) => s.name), ...states.map((s) => s.service)])];
  const out: ListedService[] = names.map((name) => {
    const svc = declared.find((s) => s.name === name);
    const state = byName.get(name);
    return {
      name,
      state: shared.has(name) ? "shared" : (state?.state ?? "down"),
      health: state?.health ?? null,
      exitCode: state?.exitCode ?? null,
      ports: allocations
        .filter((a) => a.serviceName === name)
        .map((a) => ({ host: a.port, container: a.containerPort, url: portUrl(svc, a) })),
    };
  });
  // Ports for processes outside compose (the config's `ports`) are the host's, not a service's.
  const host = allocations.filter((a) => a.serviceName === HOST_PORTS_SERVICE);
  if (host.length > 0) {
    out.push({
      name: HOST_PORTS_SERVICE,
      state: "host",
      health: null,
      exitCode: null,
      ports: host.map((a) => ({ host: a.port, container: a.containerPort, url: `http://localhost:${a.port}` })),
    });
  }
  return out;
}

/**
 * Worktrees (and orphaned stacks) with status, services, ports, and URL.
 * Read-only (wtc_list carries readOnlyHint): identities of worktrees seen
 * for the first time are computed, adopting running stacks, but never
 * recorded — no registry write, no `wtc-id`, a corrupt registry left in place.
 */
export function listWorktrees(io: CoreIo, options: ListOptions = {}): ListResult {
  const ctx = buildContext({}, { cwd: io.cwd, probeStacks: true, readOnly: true });
  const warnings = [...ctx.warnings];
  const stacks = ctx.stacks!;
  const containers = stacks.containers() ?? [];
  const only =
    options.worktrees && options.worktrees.length > 0
      ? new Set(selectWorktrees(ctx.worktrees, options.worktrees, ctx.cwd).map((w) => w.project))
      : null;

  const row = (
    entry: { index: number; branch: string; path: string; project: string; services?: string[] },
    dir: string,
    extra: Pick<ListRow, "orphan" | "unavailable" | "detached"> & { live: boolean },
  ): ListRow => {
    const allocations = safeAllocate(ctx, entry.index, dir, entry.project);
    const state = stacks.state(entry.project);
    const declared = declaredServices(ctx, dir);
    const states = stackServices(containers, entry.project);
    // A stack started with a selection is judged by those services: the others are stopped on purpose.
    const started = serviceClosure(declared, entry.services, ctx.sharedServices);
    const ready = readiness(started ? states.filter((s) => started.has(s.service)) : states);
    const anyRunning = states.some((s) => s.state === "running");
    // A service the stack should run but that has no container (removed, never
    // created) is a missing part of it, whatever the containers that exist say.
    // Only where that can be told: a worktree that is there (its compose file is
    // the one read), on an engine that says which service a container belongs to.
    const labelled = containers.some((c) => c.project === entry.project && !c.oneoff && !!c.service);
    const missing =
      extra.live && labelled
        ? expectedServices(declared, entry.services, ctx.sharedServices).filter(
            (name) => !states.some((s) => s.service === name),
          )
        : [];
    // A one-shot service that finished cleanly (a migration) is not a missing part
    // of the stack: with everything else running, the stack is up.
    const settled =
      anyRunning &&
      missing.length === 0 &&
      states.every((s) => s.state === "running" || (s.state === "exited" && s.exitCode === 0));
    const status = settled ? "up" : stackStatus(state);
    return {
      index: entry.index,
      branch: entry.branch,
      path: entry.path,
      project: entry.project,
      status: anyRunning && missing.length > 0 && status === "up" ? "partial" : status,
      running: state?.running ?? null,
      total: state?.total ?? null,
      health: !anyRunning
        ? null
        : ready.failed.length > 0 || missing.length > 0
          ? "unhealthy"
          : ready.pending.length > 0
            ? "starting"
            : "healthy",
      url: extra.live ? pickUrl(allocations, declared) : null,
      ports: portsByLabel(allocations),
      services: listedServices(declared, ctx.sharedServices, allocations, states),
      detached: extra.detached,
      orphan: extra.orphan,
      unavailable: extra.unavailable,
    };
  };

  const rows: ListRow[] = [];
  for (const wt of ctx.worktrees) {
    if (only && !only.has(wt.project)) continue;
    rows.push(row(wt, wt.path, { orphan: false, unavailable: null, detached: wt.detached, live: true }));
  }
  if (!only) {
    for (const u of ctx.unavailable) {
      rows.push(row(u, u.path, { orphan: false, unavailable: u.reason, detached: false, live: false }));
    }
    for (const o of ctx.orphans) {
      const dir = fs.existsSync(o.path) ? o.path : ctx.repoRoot;
      rows.push(row(o, dir, { orphan: true, unavailable: null, detached: false, live: false }));
    }
  }
  rows.sort((a, b) => a.index - b.index);

  if (rows.length > 0 && stacks.problem) warnings.push(stacks.problem);

  return {
    rows,
    mainPorts: allocatableMappings(ctx.portMappings, ctx.remap?.ports).map((m) => ({
      service: m.serviceName,
      port: m.defaultPort,
    })),
    warnings,
    isolationWarnings: ctx.isolationWarnings,
  };
}

/** How a worktree is named in a table: its branch, or its directory when the HEAD is detached. */
export function worktreeLabel(row: Pick<ListRow, "branch" | "detached" | "path">): string {
  if (!row.detached) return row.branch;
  const parts = path.resolve(row.path).split(path.sep).filter(Boolean);
  return `detached (${parts.slice(-2).join("/")})`;
}
