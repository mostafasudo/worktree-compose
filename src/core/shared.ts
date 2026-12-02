import { ENGINE_PROBE_TIMEOUT_MS, CommandError, run, runSafe } from "../utils/exec.js";
import { cliCall } from "../compose/engine.js";
import { field, labelsOf, listContainers, parseJsonListing } from "../compose/status.js";
import { samePath } from "../git/worktree.js";
import { expectedMainProjects } from "./seed.js";
import type { ComposeEngine } from "../compose/engine.js";
import type { OverrideExtras } from "../compose/override.js";
import type { PsContainer } from "../compose/status.js";
import type { ComposeFile } from "../compose/types.js";

/**
 * Shared services. A heavy stack — a search cluster, a queue, an analytics
 * database — is too much to run once per worktree. A service listed in the
 * config's `shared` runs once, in the main checkout's stack; each worktree
 * stack leaves it out and reaches the main one under the same name:
 *
 * - in the worktree stack the service gets a profile nothing enables, and
 *   is dropped from every `depends_on`, so compose neither starts it nor
 *   waits for it;
 * - after `up`, the main checkout's container is connected to the worktree
 *   stack's networks with the service name (and its `container_name`) as
 *   aliases, so `kafka:9092` in a worktree container is the shared broker;
 * - before the stack's networks are removed, it is disconnected again.
 *
 * Whatever lives in a shared service is shared too: that is the point,
 * and the reason a database usually stays per-worktree.
 */

/** What a stack's override needs for the shared services its compose file declares. */
export function sharedExtras(
  composeFile: ComposeFile,
  shared: ReadonlySet<string>,
): Pick<OverrideExtras, "shared" | "dependsOn"> {
  const declared = composeFile.services.filter((s) => shared.has(s.name)).map((s) => s.name);
  if (declared.length === 0) return {};
  const dependsOn: NonNullable<OverrideExtras["dependsOn"]> = {};
  for (const svc of composeFile.services) {
    if (shared.has(svc.name) || !svc.dependsOn) continue;
    if (!Object.keys(svc.dependsOn).some((dep) => shared.has(dep))) continue;
    dependsOn[svc.name] = Object.fromEntries(Object.entries(svc.dependsOn).filter(([dep]) => !shared.has(dep)));
  }
  return { shared: declared, ...(Object.keys(dependsOn).length > 0 ? { dependsOn } : {}) };
}

/** Running containers of the main checkout's own stack, by service. */
export function mainStackContainers(
  containers: PsContainer[],
  mainDirs: string[],
  worktreeProjects: ReadonlySet<string>,
): Map<string, PsContainer[]> {
  const out = new Map<string, PsContainer[]>();
  for (const c of containers) {
    if (!c.running || c.oneoff || !c.service || !c.project || !c.workingDir) continue;
    if (worktreeProjects.has(c.project)) continue;
    if (!mainDirs.some((dir) => samePath(dir, c.workingDir!))) continue;
    out.set(c.service, [...(out.get(c.service) ?? []), c]);
  }
  return out;
}

export interface SharedLinkInput {
  engine: ComposeEngine;
  project: string;
  composeFile: ComposeFile;
  shared: ReadonlySet<string>;
  /** Directories the main checkout's stack may run from (its root; the compose file's directory). */
  mainDirs: string[];
  /** The main compose file's own `name:`, when it sets one. */
  mainProjectName?: string;
  /** Compose projects of this repository's worktree stacks (never the main checkout's). */
  worktreeProjects: ReadonlySet<string>;
  /** Lists the engine's containers (tests replace it). */
  list?: () => PsContainer[];
}

/**
 * The stack's networks by the key the compose file gives them, as the
 * engine reports them (compose labels each network with its project and
 * key): a network may carry a name of its own (`name:
 * ${COMPOSE_PROJECT_NAME}-backend`). Empty when the listing fails.
 */
export function stackNetworkNames(engine: ComposeEngine, project: string): Map<string, string> {
  const out = new Map<string, string>();
  const [file, args] = cliCall(
    engine,
    "network",
    "ls",
    "--filter",
    `label=com.docker.compose.project=${project}`,
    "--format",
    "json",
  );
  try {
    for (const network of parseJsonListing(run(file, args, { timeoutMs: ENGINE_PROBE_TIMEOUT_MS }))) {
      const key = labelsOf(network)["com.docker.compose.network"];
      const name = String(field(network, "Name") ?? "");
      if (key && name) out.set(key, name);
    }
  } catch {
    // Unknown: the default names are tried instead.
  }
  return out;
}

/** The stack's own networks a service joins, by their real names (`<project>_<key>` unless the engine says otherwise). */
function stackNetworks(
  composeFile: ComposeFile,
  service: string,
  project: string,
  names: ReadonlyMap<string, string>,
): string[] {
  const svc = composeFile.services.find((s) => s.name === service);
  const fixed = new Set(composeFile.sharedNetworks.map((n) => n.key));
  const keys = svc?.networks && svc.networks.length > 0 ? svc.networks : ["default"];
  // A network with a fixed name is one every stack is already on, the main checkout's included.
  return keys.filter((key) => !fixed.has(key)).map((key) => names.get(key) ?? `${project}_${key}`);
}

/**
 * Connect the main checkout's shared containers to a worktree stack's
 * networks. Returns what was linked and a warning for each shared service
 * the stack cannot reach.
 */
export function linkSharedServices(input: SharedLinkInput): { linked: string[]; warnings: string[] } {
  const linked: string[] = [];
  const warnings: string[] = [];
  const declared = input.composeFile.services.filter((s) => input.shared.has(s.name));
  if (declared.length === 0) return { linked, warnings };

  let running: Map<string, PsContainer[]>;
  try {
    running = mainStackContainers(
      (input.list ?? (() => listContainers(input.engine)))(),
      input.mainDirs,
      input.worktreeProjects,
    );
  } catch (err) {
    return {
      linked,
      warnings: [`Could not look for the shared services' containers: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`],
    };
  }

  const networkNames = stackNetworkNames(input.engine, input.project);
  for (const svc of declared) {
    let containers = running.get(svc.name) ?? [];
    // Two stacks run from the main checkout's directory, both with this service: only the
    // main stack's is the shared one. Without a way to tell, none is connected.
    const projects = [...new Set(containers.map((c) => c.project!))];
    if (projects.length > 1) {
      const main = expectedMainProjects(input.mainDirs, input.mainProjectName).find((n) => projects.includes(n));
      if (!main) {
        warnings.push(
          `Shared service "${svc.name}" runs in several stacks started from the main checkout (${projects.join(", ")}): ` +
            `wtc does not guess which one this stack should use, so it is not connected. Stop the others, then run 'wtc start' again.`,
        );
        continue;
      }
      containers = containers.filter((c) => c.project === main);
    }
    if (containers.length === 0) {
      warnings.push(
        `Shared service "${svc.name}" is not running in the main checkout, so this stack cannot reach it. ` +
          `Start it there (docker compose up -d ${svc.name}), then run 'wtc start' again.`,
      );
      continue;
    }
    const aliases = [...new Set([svc.name, ...(svc.containerName && !svc.containerName.includes("$") ? [svc.containerName] : [])])];
    const networks = stackNetworks(input.composeFile, svc.name, input.project, networkNames);
    let connected = 0;
    for (const network of networks) {
      for (const container of containers) {
        const [file, args] = cliCall(
          input.engine,
          "network",
          "connect",
          ...aliases.flatMap((a) => ["--alias", a]),
          network,
          container.id,
        );
        try {
          run(file, args, { timeoutMs: ENGINE_PROBE_TIMEOUT_MS });
          connected++;
        } catch (err) {
          const message = err instanceof CommandError ? err.message : String(err);
          // Already connected (an earlier start): nothing to do.
          if (/already exists|already connected|is already attached/i.test(message)) {
            connected++;
            continue;
          }
          // A network none of the started services uses does not exist.
          if (/not found|no such network/i.test(message)) continue;
          warnings.push(`Could not connect shared service "${svc.name}" to ${network}: ${message.split("\n").slice(-1)[0]}`);
        }
      }
    }
    if (connected > 0) {
      linked.push(svc.name);
    } else if (networks.length > 0 && !warnings.some((w) => w.includes(`"${svc.name}"`))) {
      warnings.push(
        `Shared service "${svc.name}" could not be connected to this stack: none of its networks (${networks.join(", ")}) exists. Is a service that uses them running here?`,
      );
    }
  }
  return { linked, warnings };
}

/**
 * Disconnect the main checkout's containers from a stack's networks, so
 * the networks can be removed with the stack: the shared containers
 * `linkSharedServices` connected. A container of any other project stays
 * as it is — wtc did not connect it, and the engine then says what holds
 * the network. Best effort; returns how many connections were removed.
 */
export function unlinkSharedServices(engine: ComposeEngine, project: string, mainDirs: string[]): number {
  let removed = 0;
  const opts = { timeoutMs: ENGINE_PROBE_TIMEOUT_MS };
  const [lsFile, lsArgs] = cliCall(
    engine,
    "network",
    "ls",
    "--filter",
    `label=com.docker.compose.project=${project}`,
    "--format",
    "{{.Name}}",
  );
  const networks = (runSafe(lsFile, lsArgs, opts) ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (networks.length === 0) return removed;
  let containers: PsContainer[];
  try {
    containers = listContainers(engine);
  } catch {
    return removed;
  }
  const foreign = containers.filter(
    (c) =>
      c.running &&
      c.project !== null &&
      c.project !== project &&
      !!c.workingDir &&
      mainDirs.some((dir) => samePath(dir, c.workingDir!)),
  );
  for (const network of networks) {
    const [inspectFile, inspectArgs] = cliCall(
      engine,
      "network",
      "inspect",
      network,
      "--format",
      "{{range $id, $c := .Containers}}{{$id}}\n{{end}}",
    );
    const attached = new Set(
      (runSafe(inspectFile, inspectArgs, opts) ?? "").split("\n").map((l) => l.trim()).filter(Boolean),
    );
    for (const c of foreign) {
      if (![...attached].some((id) => id.startsWith(c.id) || c.id.startsWith(id))) continue;
      const [file, args] = cliCall(engine, "network", "disconnect", "-f", network, c.id);
      if (runSafe(file, args, opts) !== null) removed++;
    }
  }
  return removed;
}
