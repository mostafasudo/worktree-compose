import os from "node:os";
import path from "node:path";
import { suggestEnvVars } from "../ports/extract.js";
import { GENERATED_VAR_PREFIX } from "../ports/allocate.js";
import { isWithin, realPath } from "../utils/paths.js";
import { isProjectScopedName } from "./parse.js";
import type { PortMapping } from "../ports/types.js";
import type { RemapTargets } from "./override.js";
import type { ComposeFile } from "./types.js";

/**
 * Compose settings that defeat per-worktree isolation: a fixed
 * `container_name` (the second stack cannot start), and volumes/networks with
 * a fixed `name:` or `external` (every stack shares them). Services in
 * `reset` have their container_name dropped at runtime, so they are fine.
 */
export function composeIsolationWarnings(
  composeFile: ComposeFile,
  reset: ReadonlySet<string> = new Set(),
  unpinned: ReadonlySet<string> = new Set(),
): string[] {
  const warnings: string[] = [];
  for (const n of composeFile.pinnedNetworks ?? []) {
    if (unpinned.has(n)) continue;
    warnings.push(
      `Network "${n}" pins its subnet (ipam.config) — a second stack cannot create the same subnet, so it fails to start. Remove the subnet, or let the engine choose it.`,
    );
  }
  for (const svc of composeFile.services) {
    if (svc.hostNetwork) {
      warnings.push(
        `Service "${svc.name}" uses network_mode: host — it listens straight on the host, so every worktree stack would use the same ports.`,
      );
    }
  }
  for (const svc of composeFile.services) {
    if (svc.containerName && !isProjectScopedName(svc.containerName) && !reset.has(svc.name)) {
      warnings.push(
        `Service "${svc.name}" sets container_name "${svc.containerName}" — every worktree stack would use the same name and the second one fails to start. Remove container_name.`,
      );
    }
  }
  for (const v of composeFile.sharedVolumes) {
    warnings.push(
      `Volume "${v.key}" has a fixed name/external — it is shared by every worktree stack (not isolated).`,
    );
  }
  for (const n of composeFile.sharedNetworks) {
    warnings.push(
      `Network "${n.key}" has a fixed name/external — it is shared by every worktree stack (not isolated).`,
    );
  }
  return warnings;
}

/**
 * Hardcoded `host:container` port mappings that stay the same in every
 * worktree: those not in `remapped` (remapped at runtime).
 */
export function rawPortWarnings(
  portMappings: PortMapping[],
  remapped: PortMapping[] = [],
): string[] {
  const suggestions = suggestEnvVars(portMappings);
  const done = new Set(remapped);
  return portMappings
    .filter((m) => m.envVar === null && !done.has(m))
    .map((p) =>
      p.range
        ? `Service "${p.serviceName}" publishes a host port range (${p.raw}) — every worktree stack binds the same ports. ` +
          `wtc cannot remap ranges; publish single ports, or leave the range out of worktree stacks.`
        : `Service "${p.serviceName}" uses a raw port mapping (${p.raw}). ` +
          `To enable port isolation, change it to: "\${${suggestions.get(p)}:-${p.defaultPort}}:${p.containerPort}"`,
    );
}

/** A list for a one-line note: the first few items, then how many more there are. */
function brief(items: string[], full: boolean, limit = 6): string {
  if (full || items.length <= limit) return items.join(", ");
  return `${items.slice(0, limit).join(", ")} and ${items.length - limit} more ('wtc doctor' lists them all)`;
}

/**
 * What runtime remapping does, for `wtc start` (info, not warnings: the
 * stacks no longer collide). A remapped port has no variable in the compose
 * file; the note says under which generated name env values can use it.
 * Long lists are cut unless `full` (doctor).
 */
export function remapNotes(targets: RemapTargets, portMappings: PortMapping[], full = false): string[] {
  const notes: string[] = [];
  if (targets.ports.length > 0) {
    const first = targets.ports[0];
    const name = `${GENERATED_VAR_PREFIX}${suggestEnvVars(portMappings).get(first)}`;
    notes.push(
      `Remapping hardcoded host ports per worktree at runtime (your compose file is unchanged): ` +
        `${brief(targets.ports.map((m) => `${m.serviceName} ${m.raw}`), full)}. ` +
        `In env values each goes by a generated name, e.g. \${${name}}.`,
    );
  }
  if (targets.containerNames.length > 0) {
    notes.push(
      `Dropping fixed container names per worktree at runtime (your compose file is unchanged): ` +
        `${brief(targets.containerNames.map((c) => `${c.service} ("${c.name}")`), full)}.`,
    );
  }
  if ((targets.networks ?? []).length > 0) {
    notes.push(
      `Dropping fixed subnets per worktree at runtime (the engine picks a free one for each stack): ` +
        `network ${targets.networks!.map((n) => `"${n}"`).join(", ")}.`,
    );
  }
  return notes;
}

/**
 * Host directories outside the repository that services mount read-write:
 * every worktree stack mounts the very same one, so what they write there
 * is shared (two databases on one data directory corrupt it). Left out:
 * the home directory (credentials and caches are meant to be shared),
 * sockets, and read-only mounts.
 */
export function sharedHostPaths(composeFile: ComposeFile, repoRoot: string): string[] {
  const warnings: string[] = [];
  const seen = new Set<string>();
  // Bind sources are resolved against the compose file's real directory.
  const roots = [repoRoot, realPath(repoRoot), os.homedir(), realPath(os.homedir())];
  for (const svc of composeFile.services) {
    for (const bind of svc.binds ?? []) {
      if (bind.readOnly || roots.some((root) => isWithin(root, bind.source))) continue;
      if (/\.sock$/.test(bind.source) || bind.source.startsWith("/var/run/") || bind.source.startsWith("/run/")) continue;
      if (bind.source === path.parse(bind.source).root || /^\/(dev|proc|sys)(\/|$)/.test(bind.source)) continue;
      const key = `${svc.name}\0${bind.source}`;
      if (seen.has(key)) continue;
      seen.add(key);
      warnings.push(
        `Service "${svc.name}" mounts the host path ${bind.source} read-write — every worktree stack mounts the same one, so what they write there is shared (not isolated).`,
      );
    }
  }
  return warnings;
}

/** Hosts under which a container's environment can only mean "a port published on this machine". */
const PUBLISHED_HOST = /(?<![A-Za-z0-9_.-])(127\.0\.0\.1|host\.docker\.internal):(\d+)(?!\d)/g;

/**
 * `environment` values that name a host port the service's stack publishes
 * (`PLAINTEXT://127.0.0.1:9092` as a broker's advertised address): a
 * worktree stack publishes another port, so clients on the host that follow
 * the value reach the main checkout's stack. `localhost` and `0.0.0.0` are
 * left out — in a container's environment they mostly mean the container
 * itself, or the address it listens on.
 */
export function hostPortsInEnvironment(composeFile: ComposeFile, mappings: PortMapping[]): string[] {
  const published = new Map<number, PortMapping>();
  for (const m of mappings) if (!m.range) published.set(m.defaultPort, m);
  const suggestions = suggestEnvVars(mappings);
  const warnings: string[] = [];
  for (const svc of composeFile.services) {
    for (const [key, value] of Object.entries(svc.environment ?? {})) {
      for (const match of value.matchAll(PUBLISHED_HOST)) {
        const mapping = published.get(Number(match[2]));
        if (!mapping) continue;
        const name = mapping.envVar ?? `${GENERATED_VAR_PREFIX}${suggestions.get(mapping)}`;
        // A value that already follows the port's variable is per-stack.
        if (mapping.envVar && value.includes(`\${${mapping.envVar}`)) continue;
        warnings.push(
          `Service "${svc.name}": ${key} names ${match[1]}:${match[2]}, the port "${mapping.serviceName}" publishes in the main checkout (in a worktree: \${${name}}).`,
        );
        break;
      }
    }
  }
  return warnings;
}
