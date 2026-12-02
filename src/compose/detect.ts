import fs from "node:fs";
import path from "node:path";
import { resolveInside } from "../utils/paths.js";

export const COMPOSE_FILENAMES = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
];

/** Directories searched for a compose file when the repository root has none. */
const COMPOSE_DIRS = ["docker", ".docker", "compose", "deploy", "infra", ".devcontainer"];

export function detectComposeFile(repoRoot: string): string | null {
  for (const name of COMPOSE_FILENAMES) {
    const full = path.join(repoRoot, name);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

export interface ComposeRoots {
  /** The files compose is given, absolute, in order; empty when none was found. */
  files: string[];
  /**
   * Compose would not find these by itself from the repository root (a
   * custom name, a subdirectory, several files): every call must name them.
   */
  custom: boolean;
  /** Said once, when wtc picked a file outside the repository root by itself. */
  note?: string;
}

/**
 * The project's compose files: the config's `composeFile` (one path or
 * several, relative to the repository root), else a default name at the
 * root, else the single compose file in a usual subdirectory (`docker/`,
 * `deploy/`, `.devcontainer/`…). Several candidates there are an error
 * that names them: wtc does not guess which one is the project's.
 */
export function resolveComposeRoots(repoRoot: string, configured?: string | string[]): ComposeRoots {
  if (configured !== undefined) {
    const entries = Array.isArray(configured) ? configured : [configured];
    const files = entries.map((entry) => {
      const abs = resolveInside(repoRoot, entry);
      if (!abs) {
        throw new Error(`Invalid "composeFile" entry "${entry}": it must be a path inside the repository.`);
      }
      const stat = fs.statSync(abs, { throwIfNoEntry: false });
      if (!stat) {
        throw new Error(`"composeFile" entry "${entry}" does not exist (${abs}).`);
      }
      if (!stat.isFile()) {
        throw new Error(`"composeFile" entry "${entry}" is not a file (${abs}): name the compose file itself.`);
      }
      return abs;
    });
    const isDefault =
      files.length === 1 &&
      path.dirname(files[0]) === path.resolve(repoRoot) &&
      detectComposeFile(repoRoot) === files[0];
    return { files, custom: !isDefault };
  }

  const atRoot = detectComposeFile(repoRoot);
  if (atRoot) return { files: [atRoot], custom: false };

  const found: string[] = [];
  for (const dir of COMPOSE_DIRS) {
    const file = detectComposeFile(path.join(repoRoot, dir));
    if (file) found.push(file);
  }
  if (found.length === 1) {
    const rel = path.relative(repoRoot, found[0]);
    return {
      files: found,
      custom: true,
      note: `Using ${rel} as the compose file (none at the repository root). Set "composeFile" in .wtcrc.json to choose another.`,
    };
  }
  if (found.length > 1) {
    throw new Error(
      `No compose file at the root of ${repoRoot}, and several elsewhere: ${found
        .map((f) => path.relative(repoRoot, f))
        .join(", ")}. Set "composeFile" in .wtcrc.json to the one (or the list) your project runs.`,
    );
  }
  return { files: [], custom: false };
}
