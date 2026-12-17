import { listContainers, stackStatus } from "../compose/status.js";
import { runAsync, tailLines } from "../utils/exec.js";
import { composeArgs, composeBin } from "../compose/engine.js";
import type { ComposeEngine } from "../compose/engine.js";
import type { PsContainer, StackState, StackStatus } from "../compose/status.js";
import type { ComposeService } from "../compose/types.js";
import type { ComposeCallEnv } from "./compose.js";

/** One service of a stack, as the engine reports its containers. */
export interface ServiceState {
  service: string;
  /**
   * `running`, `exited`, `created`, `restarting`, `paused`, `dead` — the
   * least settled state among the service's containers.
   */
  state: string;
  /** `healthy`, `unhealthy`, `starting`, or null without a healthcheck. */
  health: PsContainer["health"];
  /** Exit code when the service's container has exited. */
  exitCode: number | null;
  /** Host ports its containers publish. */
  ports: number[];
}

/** What a service's state means for "is the stack ready?". */
export type ServiceVerdict = "ready" | "pending" | "failed";

export function serviceVerdict(s: ServiceState): ServiceVerdict {
  if (s.state === "running") {
    if (s.health === "unhealthy") return "failed";
    return s.health === "starting" ? "pending" : "ready";
  }
  // A one-shot service (a migration, a seed job) that finished cleanly is done.
  // An exit code the engine did not report proves nothing: not ready, not failed.
  if (s.state === "exited") return s.exitCode === 0 ? "ready" : s.exitCode === null ? "pending" : "failed";
  if (s.state === "dead") return "failed";
  // created (waiting for a dependency), restarting, paused, removing…
  return "pending";
}

/** How settled a container state is: among equals, a service is described by its least settled container. */
const STATE_ORDER = ["dead", "exited", "restarting", "created", "paused", "running"];
/** How far from ready a verdict is. */
const VERDICT_ORDER: ServiceVerdict[] = ["failed", "pending", "ready"];

/**
 * The services `names` and everything they depend on, as `compose up
 * <names>` brings them up — or null for "every service" (no names).
 * `left` are services the stack does not run (the shared ones): they are
 * not part of it, and neither is what only they depend on.
 */
export function serviceClosure(
  services: Pick<ComposeService, "name" | "dependsOn">[],
  names: readonly string[] | null | undefined,
  left: ReadonlySet<string> = new Set(),
): Set<string> | null {
  if (!names || names.length === 0) return null;
  const byName = new Map(services.map((s) => [s.name, s]));
  const out = new Set<string>();
  const visit = (name: string) => {
    if (out.has(name) || left.has(name)) return;
    out.add(name);
    for (const dep of Object.keys(byName.get(name)?.dependsOn ?? {})) visit(dep);
  };
  names.forEach(visit);
  return out;
}

/**
 * The services a stack is expected to have a container for: the started
 * selection (with what it depends on), or every service compose starts by
 * itself — not a shared one, not one behind a profile, not one that never
 * has a container.
 */
export function expectedServices(
  services: Pick<ComposeService, "name" | "dependsOn" | "profiles" | "noContainer">[],
  selection: readonly string[] | null | undefined,
  shared: ReadonlySet<string> = new Set(),
): string[] {
  const started = serviceClosure(services, selection, shared);
  return services
    .filter((s) => !shared.has(s.name) && !s.noContainer)
    .filter((s) => (started ? started.has(s.name) : (s.profiles ?? []).length === 0))
    .map((s) => s.name);
}

/**
 * The services of `project`, from a container listing (one-off `compose
 * run` containers left out). With `only`, just those services: a stack
 * started with a selection still has the stopped containers of the
 * services left out, and their exit codes say nothing about this start.
 */
export function stackServices(
  containers: PsContainer[],
  project: string,
  only: ReadonlySet<string> | null = null,
): ServiceState[] {
  const byService = new Map<string, ServiceState>();
  for (const c of containers) {
    if (c.project !== project || c.oneoff) continue;
    const name = c.service ?? c.name;
    if (only && !only.has(name)) continue;
    const own: ServiceState = { service: name, state: c.state, health: c.health, exitCode: c.exitCode, ports: [...c.hostPorts] };
    const existing = byService.get(name);
    if (!existing) {
      byService.set(name, own);
      continue;
    }
    // Several containers (replicas): the one furthest from ready speaks for the
    // service — a failed one before one still starting before a ready one —
    // and among equals the least settled.
    const distance = (s: ServiceState) => VERDICT_ORDER.indexOf(serviceVerdict(s));
    const rank = (state: string) => (STATE_ORDER.includes(state) ? STATE_ORDER.indexOf(state) : 0);
    const worse =
      distance(own) !== distance(existing) ? distance(own) < distance(existing) : rank(own.state) < rank(existing.state);
    byService.set(name, {
      ...(worse ? own : existing),
      ports: [...new Set([...existing.ports, ...c.hostPorts])],
    });
  }
  return [...byService.values()].sort((a, b) => a.service.localeCompare(b.service));
}

/** `web: unhealthy`, `seed: exited (1)`, `api: starting`. */
export function describeService(s: ServiceState): string {
  if (s.state === "running") return `${s.service}: ${s.health ?? "running"}`;
  if (s.state === "exited" && s.exitCode !== null) return `${s.service}: exited (${s.exitCode})`;
  return `${s.service}: ${s.state}`;
}

export interface Readiness {
  ready: boolean;
  services: ServiceState[];
  failed: ServiceState[];
  pending: ServiceState[];
}

export function readiness(services: ServiceState[]): Readiness {
  const failed = services.filter((s) => serviceVerdict(s) === "failed");
  const pending = services.filter((s) => serviceVerdict(s) === "pending");
  // A stack with no container at all has nothing left to wait for.
  return { ready: failed.length === 0 && pending.length === 0, services, failed, pending };
}

/** How a stack stands, as `wtc list` and `wtc doctor` both report it. */
export interface StackJudgement {
  /** up · partial · exited · down · ? (engine unavailable) */
  status: StackStatus;
  /**
   * `healthy` (every started service ready), `starting` (some still coming
   * up), `unhealthy` (one failed its healthcheck, exited with an error, or
   * has no container although the stack should run it); null when nothing runs.
   */
  health: "healthy" | "unhealthy" | "starting" | null;
  /** The stack's services, as its containers report them. */
  states: ServiceState[];
}

export interface StackInput {
  project: string;
  /** Running and total containers, or null when the engine cannot be reached. */
  state: StackState | null;
  /** The engine's containers (none when it could only count them per project). */
  containers: PsContainer[];
  /** The services its compose file declares. */
  declared: ComposeService[];
  /** The services the worktree was started with (`--service`), if any. */
  selection?: readonly string[] | null;
  shared: ReadonlySet<string>;
  /** Its compose file is the one read (a worktree that is there): a service without a container is then missing. */
  live: boolean;
}

/**
 * Judge a stack from its containers. A one-shot service that finished
 * cleanly (a migration) is not a missing part of it: with everything else
 * running, the stack is up. A service it should run that has no container
 * makes a running stack partial.
 */
export function judgeStack(input: StackInput): StackJudgement {
  const { project, state, containers, declared, selection, shared, live } = input;
  const states = stackServices(containers, project);
  // A stack started with a selection is judged by those services: the others are stopped on purpose.
  const started = serviceClosure(declared, selection, shared);
  const ready = readiness(started ? states.filter((s) => started.has(s.service)) : states);
  const anyRunning = states.some((s) => s.state === "running");
  // A service the stack should run but that has no container (removed, never
  // created) is a missing part of it, whatever the containers that exist say.
  // Only where that can be told: a worktree that is there (its compose file is
  // the one read), on an engine that says which service a container belongs to.
  const labelled = containers.some((c) => c.project === project && !c.oneoff && !!c.service);
  const missing =
    live && labelled
      ? expectedServices(declared, selection, shared).filter((name) => !states.some((s) => s.service === name))
      : [];
  const settled =
    anyRunning &&
    missing.length === 0 &&
    states.every((s) => s.state === "running" || (s.state === "exited" && s.exitCode === 0));
  const status = settled ? "up" : stackStatus(state);
  return {
    status: anyRunning && missing.length > 0 && status === "up" ? "partial" : status,
    health: !anyRunning
      ? null
      : ready.failed.length > 0 || missing.length > 0
        ? "unhealthy"
        : ready.pending.length > 0
          ? "starting"
          : "healthy",
    states,
  };
}

export interface WaitOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Called when the set of services still starting changes. */
  onProgress?: (message: string) => void;
  /** Lists the engine's containers (tests replace it). */
  list?: () => PsContainer[];
  pollMs?: number;
  /** Judge only these services (see `stackServices`). */
  only?: ReadonlySet<string> | null;
  /** Services that must have a container: one that has none is still coming, not ready. */
  expected?: readonly string[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait until every service of the stack is ready: running (and healthy,
 * where it has a healthcheck), or finished with exit code 0. Returns as
 * soon as one has failed — unhealthy, or exited with an error — or when
 * the time is up; the result says which services are not ready.
 */
export async function waitForStack(
  engine: ComposeEngine,
  project: string,
  opts: WaitOptions,
): Promise<Readiness & { timedOut: boolean }> {
  const list = opts.list ?? (() => listContainers(engine));
  const deadline = Date.now() + opts.timeoutMs;
  let last = "";
  for (;;) {
    if (opts.signal?.aborted) throw new Error("Cancelled.");
    let containers: PsContainer[];
    try {
      containers = list();
    } catch (err) {
      // The engine did not answer this once (a slow `ps`): ask again, unless the time is up.
      if (Date.now() >= deadline) throw err;
      await sleep(Math.min(opts.pollMs ?? 1000, Math.max(0, deadline - Date.now())));
      continue;
    }
    const services = stackServices(containers, project, opts.only);
    // An expected service without a container is still to come — where the engine
    // says which service a container belongs to (else none could ever match).
    const own = containers.filter((c) => c.project === project && !c.oneoff);
    if (own.length === 0 || own.some((c) => !!c.service)) {
      for (const name of opts.expected ?? []) {
        if (!services.some((s) => s.service === name)) {
          services.push({ service: name, state: "missing", health: null, exitCode: null, ports: [] });
        }
      }
    }
    const state = readiness(services);
    if (state.ready || state.failed.length > 0) return { ...state, timedOut: false };
    const waiting = state.pending.map(describeService).join(", ");
    if (waiting !== last) {
      last = waiting;
      opts.onProgress?.(waiting ? `Waiting for ${waiting}` : "Waiting for the stack's containers");
    }
    if (Date.now() >= deadline) return { ...state, timedOut: true };
    await sleep(Math.min(opts.pollMs ?? 1000, Math.max(0, deadline - Date.now())));
  }
}

export interface LogCall {
  cwd: string;
  env?: ComposeCallEnv;
  signal?: AbortSignal;
}

/**
 * The last lines each of `services` logged, as an indented block per
 * service — what a person (or an agent) needs to see why a stack did not
 * come up, without a second command. Empty when nothing could be read.
 */
export async function serviceLogTails(
  engine: ComposeEngine,
  project: string,
  services: string[],
  call: LogCall,
  lines = 15,
): Promise<string> {
  const blocks: string[] = [];
  for (const service of services.slice(0, 5)) {
    try {
      const result = await runAsync(
        composeBin(engine),
        composeArgs(engine, project, "logs", "--no-color", "--tail", String(lines), service),
        { cwd: call.cwd, env: mergedEnv(call.env), signal: call.signal, timeoutMs: 20_000 },
      );
      const text = tailLines(`${result.stdout}\n${result.stderr}`.trim(), lines);
      if (text) blocks.push(`--- ${service}: last ${lines} log lines ---\n${text}`);
    } catch {
      // No logs is not worth failing a diagnosis for.
    }
  }
  return blocks.join("\n");
}

function mergedEnv(env: ComposeCallEnv | undefined): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, ...env };
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out;
}

/**
 * Why a stack is not up, in a few lines: each service that failed or is
 * still starting, then the failed ones' last log lines.
 */
export async function diagnoseStack(
  engine: ComposeEngine,
  project: string,
  call: LogCall,
  list: () => PsContainer[] = () => listContainers(engine),
  only: ReadonlySet<string> | null = null,
): Promise<string> {
  let state: Readiness;
  try {
    state = readiness(stackServices(list(), project, only));
  } catch {
    return "";
  }
  const troubled = [...state.failed, ...state.pending];
  if (troubled.length === 0) return "";
  const summary = `Not ready: ${troubled.map(describeService).join(", ")}.`;
  const logs = await serviceLogTails(engine, project, state.failed.map((s) => s.service), call);
  return logs ? `${summary}\n${logs}` : summary;
}
