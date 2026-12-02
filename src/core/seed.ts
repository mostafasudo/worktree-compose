import path from "node:path";
import { ENGINE_PROBE_TIMEOUT_MS, run, runAsync, runSafe } from "../utils/exec.js";
import { cliCall } from "../compose/engine.js";
import { field, labelsOf, parseJsonListing, PROJECT_LABELS } from "../compose/status.js";
import { samePath } from "../git/worktree.js";
import { envFileValue } from "../compose/override.js";
import type { ComposeEngine } from "../compose/engine.js";
import type { PsContainer } from "../compose/status.js";
import type { ComposeFile } from "../compose/types.js";
import type { Reporter } from "../utils/log.js";

/**
 * Warm starts. A new worktree stack begins with empty volumes: an empty
 * database to create, migrate and seed, dependency caches to refill. With
 * `seedVolumes`, the first start copies the main checkout stack's named
 * volumes into the new stack's instead, so it comes up with the data and
 * caches the main checkout already has.
 *
 * A volume is copied only when the worktree stack does not have it yet;
 * afterwards the two are independent. The copy runs in a throwaway
 * container. Containers writing to the source volume are paused for the
 * copy, so what is copied is a consistent snapshot (the state a database
 * recovers from after a power cut), and resumed right after.
 */

const VOLUME_LABEL = "com.docker.compose.volume";

/** Image of the throwaway container that copies a volume (needs `sh` and `cp -a`). */
export function helperImage(env: NodeJS.ProcessEnv = process.env): string {
  return env.WTC_HELPER_IMAGE?.trim() || "busybox:stable";
}

/** The name compose gives a project by default: its directory's, lower-cased, without what compose drops. */
export function defaultProjectName(dir: string): string {
  return path
    .basename(path.resolve(dir))
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/^[_-]+/, "");
}

/**
 * The names compose would give the main checkout's stack, most
 * authoritative first: its `COMPOSE_PROJECT_NAME`, the compose file's own
 * `name:`, then the name compose derives from the directory.
 */
export function expectedMainProjects(mainDirs: string[], declaredName?: string): string[] {
  const names: string[] = [];
  for (const dir of mainDirs) {
    const fromEnv = envFileValue(path.join(dir, ".env"), "COMPOSE_PROJECT_NAME");
    if (fromEnv) names.push(fromEnv);
  }
  if (declaredName) names.push(declaredName);
  for (const dir of mainDirs) {
    const derived = defaultProjectName(dir);
    if (derived) names.push(derived);
  }
  return [...new Set(names)];
}

/** Compose projects of containers that ran from the main checkout's directories. */
function observedMainProjects(
  containers: PsContainer[],
  mainDirs: string[],
  worktreeProjects: ReadonlySet<string>,
): string[] {
  const names = new Set<string>();
  for (const c of containers) {
    if (!c.project || !c.workingDir || worktreeProjects.has(c.project)) continue;
    if (mainDirs.some((dir) => samePath(dir, c.workingDir!))) names.add(c.project);
  }
  return [...names];
}

/**
 * Compose projects the main checkout's stack may run as: the project of any
 * container that ran from its directory, then the names compose would give
 * it (see `expectedMainProjects`).
 */
export function mainProjectNames(
  containers: PsContainer[],
  mainDirs: string[],
  worktreeProjects: ReadonlySet<string>,
  declaredName?: string,
): string[] {
  return [
    ...new Set([
      ...observedMainProjects(containers, mainDirs, worktreeProjects),
      ...expectedMainProjects(mainDirs, declaredName),
    ]),
  ].filter((n) => !worktreeProjects.has(n));
}

interface VolumeEntry {
  name: string;
  project: string | null;
  key: string | null;
}

function listVolumes(engine: ComposeEngine): VolumeEntry[] {
  const [file, args] = cliCall(engine, "volume", "ls", "--format", "json");
  return parseJsonListing(run(file, args, { timeoutMs: ENGINE_PROBE_TIMEOUT_MS })).map((v) => {
    const labels = labelsOf(v);
    return {
      name: String(field(v, "Name") ?? ""),
      project: PROJECT_LABELS.map((l) => labels[l]).find(Boolean) ?? null,
      key: labels[VOLUME_LABEL] ?? null,
    };
  });
}

export interface SeedInput {
  engine: ComposeEngine;
  project: string;
  composeFile: ComposeFile;
  /** `true`: every volume of the project; or the volume keys to copy. */
  volumes: true | string[];
  /**
   * The volumes the services this start brings up mount: only those are
   * copied. A shared service's volume, or one of a service left out, would
   * be copied for nothing — and its containers paused for it.
   */
  mounted?: ReadonlySet<string>;
  mainDirs: string[];
  /** The main compose file's own `name:`, when it sets one. */
  mainProjectName?: string;
  worktreeProjects: ReadonlySet<string>;
  containers: PsContainer[];
  reporter: Reporter;
  signal?: AbortSignal;
}

/** How long one volume's copy may take (an image pull included) before it is given up and its writers resumed. */
const SEED_COPY_TIMEOUT_MS = 30 * 60 * 1000;

export interface SeedResult {
  seeded: string[];
  warnings: string[];
}

/**
 * Copy the main checkout stack's volumes into the worktree stack's, for
 * each volume the worktree stack does not have yet. Never touches a volume
 * that exists.
 */
export async function seedVolumes(input: SeedInput): Promise<SeedResult> {
  const result: SeedResult = { seeded: [], warnings: [] };
  const declared = input.composeFile.projectVolumes ?? [];
  const wanted = [...new Set(input.volumes === true ? declared : input.volumes)];
  for (const key of wanted) {
    if (!declared.includes(key)) {
      result.warnings.push(`"seedVolumes" names "${key}", which is not a volume of the compose file's own (or has a fixed name); skipped.`);
    }
  }
  const keys = wanted.filter((key) => declared.includes(key) && (!input.mounted || input.mounted.has(key)));
  if (keys.length === 0) return result;

  let volumes: VolumeEntry[];
  try {
    volumes = listVolumes(input.engine);
  } catch (err) {
    result.warnings.push(`Could not list volumes to seed from: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    return result;
  }
  const existing = new Set(volumes.map((v) => v.name));
  // Where the main checkout's stack was seen running comes first; a name compose
  // would only give it by default never outranks that.
  const observed = observedMainProjects(input.containers, input.mainDirs, input.worktreeProjects);
  const tiers = [
    observed,
    ...expectedMainProjects(input.mainDirs, input.mainProjectName)
      .filter((n) => !input.worktreeProjects.has(n) && !observed.includes(n))
      .map((n) => [n]),
  ];
  const sourcesOf = (key: string): VolumeEntry[] => {
    for (const tier of tiers) {
      const found = volumes.filter((v) => v.key === key && v.project !== null && tier.includes(v.project));
      if (found.length > 0) return found;
    }
    return [];
  };

  for (const key of keys) {
    if (input.signal?.aborted) break;
    const dst = `${input.project}_${key}`;
    if (existing.has(dst)) continue;
    const sources = sourcesOf(key);
    if (sources.length === 0) continue; // the main checkout has no such volume: nothing to copy
    if (sources.length > 1) {
      result.warnings.push(
        `Volume "${key}" exists in several stacks run from the main checkout (${sources.map((s) => s.name).join(", ")}): ` +
          `not seeded, because wtc does not guess which one to copy. The stack starts with an empty one.`,
      );
      continue;
    }
    const src = sources[0];
    const stillPaused: string[] = [];
    const pausedNotes = () =>
      stillPaused.map((id) => {
        const [file, args] = cliCall(input.engine, "unpause", id);
        return `Container ${id} of the main checkout's stack is still paused after copying "${key}": resume it with '${[file, ...args].join(" ")}'.`;
      });
    try {
      await copyVolume(input, src.name, dst, key, stillPaused);
      result.seeded.push(key);
    } catch (err) {
      // A partly filled volume would look seeded next time, and the stack would start on it: it must go.
      const [file, args] = cliCall(input.engine, "volume", "rm", "-f", dst);
      if (runSafe(file, args, { timeoutMs: ENGINE_PROBE_TIMEOUT_MS }) === null) {
        throw new Error(
          [
            `Could not seed volume "${key}" from ${src.name} (${lastErrorLine(err)}), and could not remove the partly filled ${dst}. ` +
              `Remove it ('${[file, ...args].join(" ")}'), then start again.`,
            ...pausedNotes(),
          ].join(" "),
        );
      }
      result.warnings.push(
        `Could not seed volume "${key}" from ${src.name}: ${lastErrorLine(err)}. The stack starts with an empty one.`,
      );
    }
    result.warnings.push(...pausedNotes());
  }
  return result;
}

/** The line of a failed command's output that says what went wrong (docker ends with a usage hint). */
function lastErrorLine(err: unknown): string {
  const lines = (err instanceof Error ? err.message : String(err))
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^Run '.* --help' for more information/.test(l) && !/^See '.* --help'/.test(l));
  return lines[lines.length - 1] ?? "unknown error";
}

async function copyVolume(
  input: SeedInput,
  src: string,
  dst: string,
  key: string,
  /** Filled with the containers that could not be resumed. */
  stillPaused: string[],
): Promise<void> {
  const { engine, project } = input;
  const opts = { timeoutMs: ENGINE_PROBE_TIMEOUT_MS };
  const [createFile, createArgs] = cliCall(
    engine,
    "volume",
    "create",
    "--label",
    `com.docker.compose.project=${project}`,
    "--label",
    `${VOLUME_LABEL}=${key}`,
    dst,
  );
  run(createFile, createArgs, opts);

  // Containers writing to the source are paused, so the copy is one moment's state.
  const [psFile, psArgs] = cliCall(engine, "ps", "-q", "--filter", `volume=${src}`, "--filter", "status=running");
  const listed = runSafe(psFile, psArgs, opts);
  // Copying while something may still write would be a seed nobody can trust.
  if (listed === null) throw new Error("could not list the containers that write to it");
  const writers = listed.split("\n").map((l) => l.trim()).filter(Boolean);
  // An image that is certainly on this machine: the one of a container that mounts the
  // volume. The helper image is the fallback (it may have to be pulled).
  const [imgFile, imgArgs] = cliCall(engine, "ps", "-a", "--filter", `volume=${src}`, "--format", "{{.Image}}");
  const images = [
    ...new Set([
      ...(runSafe(imgFile, imgArgs, opts) ?? "").split("\n").map((l) => l.trim()).filter(Boolean),
      helperImage(),
    ]),
  ];
  const paused: string[] = [];
  try {
    for (const id of writers) {
      const [file, args] = cliCall(engine, "pause", id);
      if (runSafe(file, args, opts) === null) throw new Error(`could not pause container ${id}, which writes to it`);
      paused.push(id);
    }
    input.reporter.info(`Seeding volume ${key} from the main checkout (${src})...`);
    let failure: unknown = null;
    for (const image of images) {
      const [runFile, runArgs] = cliCall(
        engine,
        "run",
        "--rm",
        "--network",
        "none",
        // Root, whatever user the image runs as: ownership must be copied as it is.
        "--user",
        "0:0",
        "--entrypoint",
        "sh",
        "-v",
        `${src}:/from:ro`,
        "-v",
        `${dst}:/to`,
        image,
        "-c",
        "cp -a /from/. /to/",
      );
      try {
        await runAsync(runFile, runArgs, { signal: input.signal, timeoutMs: SEED_COPY_TIMEOUT_MS });
        failure = null;
        break;
      } catch (err) {
        // No shell in that image, or it could not be pulled: try the next one.
        failure = err;
        if (input.signal?.aborted) break;
      }
    }
    if (failure) throw failure;
  } finally {
    for (const id of paused) {
      const [file, args] = cliCall(engine, "unpause", id);
      if (runSafe(file, args, opts) !== null) continue;
      // The main checkout's database must not stay frozen over one failed call: once more.
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (runSafe(file, args, opts) === null) stillPaused.push(id);
    }
  }
}
