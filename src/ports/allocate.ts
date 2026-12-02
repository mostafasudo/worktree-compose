import { suggestEnvVars } from "./extract.js";
import type { PortMapping, PortAllocation } from "./types.js";

const BASE_OFFSET = 20000;

export function allocatePort(
  defaultPort: number,
  worktreeIndex: number,
  portStride: number = 1,
): number {
  let port = BASE_OFFSET + defaultPort + worktreeIndex * portStride;

  if (port > 65535) {
    port = defaultPort + 100 * worktreeIndex;
  }

  if (port > 65535 || port < 1024) {
    throw new Error(
      `Cannot allocate port for default ${defaultPort} at worktree index ${worktreeIndex}. ` +
        `Computed port ${port} is out of valid range (1024-65535).`,
    );
  }

  return port;
}

/**
 * The mappings that get a host port of their own: each `${VAR:-port}`
 * mapping (an exact repeat, e.g. the same variable for tcp and udp, only
 * once), then each hardcoded mapping in `remapped` (remapped at runtime,
 * see compose/override.ts) whose default port is not already covered — the
 * allocated port depends only on the default port, so `53:53/tcp` and
 * `53:53/udp` share one.
 */
export function allocatableMappings(
  mappings: PortMapping[],
  remapped: PortMapping[] = [],
): PortMapping[] {
  const out: PortMapping[] = [];
  const declared = new Set<string>();
  const defaults = new Set<number>();
  for (const m of mappings) {
    const key = `${m.envVar}\0${m.defaultPort}`;
    if (m.envVar === null || declared.has(key)) continue;
    declared.add(key);
    // A port for a process on the host (`raw` is empty) is not a compose publish: a
    // hardcoded compose port with the same default still needs a port of its own.
    if (m.raw !== "") defaults.add(m.defaultPort);
    out.push(m);
  }
  for (const m of remapped) {
    if (m.envVar !== null || m.range || defaults.has(m.defaultPort)) continue;
    defaults.add(m.defaultPort);
    out.push(m);
  }
  return out;
}

/** `allocatePort`, or null for a hardcoded mapping whose port has nowhere to move (it stays as it is). */
function allocateOrKeep(m: PortMapping, worktreeIndex: number, portStride: number): number | null {
  if (m.envVar !== null) return allocatePort(m.defaultPort, worktreeIndex, portStride);
  try {
    return allocatePort(m.defaultPort, worktreeIndex, portStride);
  } catch {
    return null;
  }
}

/**
 * Ports for one worktree: every `${VAR:-port}` mapping, plus the hardcoded
 * mappings in `remapped` (envVar null). A hardcoded port that cannot be
 * moved within range (e.g. 65500) gets no allocation and stays as it is;
 * a variable's port that cannot throws, as before.
 */
export function allocateWorktreePorts(
  mappings: PortMapping[],
  worktreeIndex: number,
  portStride: number = 1,
  remapped: PortMapping[] = [],
): PortAllocation[] {
  const allocations: PortAllocation[] = allocatableMappings(mappings, remapped).flatMap((m) => {
    const port = allocateOrKeep(m, worktreeIndex, portStride);
    return port === null
      ? []
      : [{
          serviceName: m.serviceName,
          envVar: m.envVar,
          port,
          containerPort: m.containerPort,
          defaultPort: m.defaultPort,
        }];
  });

  const seen = new Set<number>();
  for (const a of allocations) {
    if (seen.has(a.port)) {
      throw new Error(
        `Port collision: ${a.port} is assigned to multiple services in worktree ${worktreeIndex}.`,
      );
    }
    seen.add(a.port);
  }

  return allocations;
}

/**
 * How a mapping's port is keyed in the registry and named in output: its
 * variable, or `<service>:<default port>` for a hardcoded host port.
 */
export function mappingLabel(m: Pick<PortMapping, "envVar" | "serviceName" | "defaultPort">): string {
  return m.envVar ?? `${m.serviceName}:${m.defaultPort}`;
}

/** Prefix of the variables wtc generates for hardcoded ports. */
export const GENERATED_VAR_PREFIX = "WTC_";

/**
 * The name each allocatable mapping's port goes by in env values: its
 * compose variable, or `WTC_<SERVICE>_PORT` (`WTC_<SERVICE>_<CONTAINER>_PORT`
 * for a service's further ports) for a hardcoded one. The prefix keeps a
 * generated name from ever shadowing a variable the project uses for
 * something else, such as an in-container `REDIS_PORT`.
 */
export function portVariables(mappings: PortMapping[]): Map<PortMapping, string> {
  const out = new Map<PortMapping, string>();
  const suggested = suggestEnvVars(mappings);
  // A project may itself declare a variable called WTC_WEB_PORT: a generated name steps aside.
  const taken = new Set(mappings.flatMap((m) => (m.envVar ? [m.envVar] : [])));
  for (const m of mappings) {
    if (m.envVar) {
      out.set(m, m.envVar);
      continue;
    }
    const base = `${GENERATED_VAR_PREFIX}${suggested.get(m)}`;
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
    taken.add(name);
    out.set(m, name);
  }
  return out;
}

export interface ResolvePortsOptions {
  /** Ports this worktree's stack already holds, by label (the registry). */
  recorded?: Record<string, number>;
  /**
   * Host ports nothing may be allocated on: the ports other worktrees hold,
   * ports this stack keeps as written, and ports found busy on the host.
   */
  taken?: ReadonlySet<number>;
}

/**
 * Ports for one worktree's stack. A port the worktree already holds stays.
 * Every other mapping starts from `20000 + default + index × stride` and,
 * when that port is taken (by another worktree, another mapping of this
 * stack, or the host), moves up to the next free one — so clustered default
 * ports, a second repository on the same formula, or a busy host port never
 * make two stacks collide. A hardcoded port with nowhere to move gets no
 * allocation and stays as written; a variable's port that cannot be
 * allocated throws.
 */
export function resolveWorktreePorts(
  mappings: PortMapping[],
  worktreeIndex: number,
  portStride: number = 1,
  remapped: PortMapping[] = [],
  opts: ResolvePortsOptions = {},
): PortAllocation[] {
  const list = allocatableMappings(mappings, remapped);
  const variables = portVariables(mappings);
  const used = new Set<number>(opts.taken ?? []);
  const chosen = new Map<PortMapping, number>();

  for (const m of list) {
    const port = opts.recorded?.[mappingLabel(m)];
    if (port === undefined || used.has(port)) continue;
    chosen.set(m, port);
    used.add(port);
  }

  // Formula ports first, so one busy port does not push its neighbours off theirs.
  const pending: { mapping: PortMapping; from: number }[] = [];
  for (const m of list) {
    if (chosen.has(m)) continue;
    const port = allocateOrKeep(m, worktreeIndex, portStride);
    if (port === null) continue;
    if (used.has(port)) {
      pending.push({ mapping: m, from: port });
    } else {
      chosen.set(m, port);
      used.add(port);
    }
  }
  for (const { mapping, from } of pending) {
    let port = from + 1;
    while (port <= 65535 && used.has(port)) port++;
    if (port > 65535) {
      if (mapping.envVar === null) continue;
      throw new Error(
        `Cannot allocate a free port for ${mapping.envVar} (default ${mapping.defaultPort}) at worktree index ${worktreeIndex}: every port from ${from} to 65535 is taken.`,
      );
    }
    chosen.set(mapping, port);
    used.add(port);
  }

  return list.flatMap((m) => {
    const port = chosen.get(m);
    return port === undefined
      ? []
      : [{
          serviceName: m.serviceName,
          envVar: m.envVar,
          port,
          containerPort: m.containerPort,
          defaultPort: m.defaultPort,
          variable: variables.get(m),
        }];
  });
}

/**
 * Environment variables for a `docker compose` invocation so `${VAR}`
 * interpolation resolves to the allocated ports. Shell environment values take
 * precedence over `.env` files, which makes this independent of the configured
 * env filename — Compose never reads `.env.development` (or any custom name)
 * for interpolation, only the project `.env`, `--env-file`, and the process
 * environment.
 */
export function allocationEnv(
  allocations: PortAllocation[],
): Record<string, string> {
  return Object.fromEntries(
    allocations.flatMap((a) => {
      const name = a.envVar ?? a.variable;
      return name ? [[name, String(a.port)]] : [];
    }),
  );
}

/**
 * How a port is named in output (`wtc list`, `ports` in JSON and MCP): its
 * variable, or `<service>:<default port>` for a hardcoded port remapped at
 * runtime — no variable holds that one.
 */
export function portLabel(a: PortAllocation): string {
  return a.envVar ?? `${a.serviceName}:${a.defaultPort}`;
}

/** `{ label: port }` for output. */
export function portsByLabel(allocations: PortAllocation[]): Record<string, number> {
  return Object.fromEntries(allocations.map((a) => [portLabel(a), a.port]));
}
