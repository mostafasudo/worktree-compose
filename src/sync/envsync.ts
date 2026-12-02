import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isSameFile, lstatQuiet, parentPlacement, prepareWritablePath } from "../utils/paths.js";
import { withStateLock } from "../state/registry.js";
import { trackedPaths } from "./files.js";
import {
  findEnvSource,
  injectPortOverrides,
  isLocalEnvFileName,
  prepareEnvFile,
  rewriteHostPorts,
} from "./env.js";
import type { EnvTarget, InjectOptions } from "./env.js";
import type { PortAllocation } from "../ports/types.js";

/**
 * Env files for one worktree. Two rules shape everything here:
 *
 * 1. wtc never changes a file the worktree's branch tracks. A tracked
 *    `.env.development` stays exactly as the branch has it, so nothing of
 *    wtc's shows up in `git status` or lands in a commit. What wtc would
 *    have written there goes into the file's `.local` sibling
 *    (`.env.development.local`), the name dotenv loaders read on top of it.
 * 2. Untracked env files are local to a checkout — git cannot bring them
 *    into a worktree — so wtc brings them: the configured env file is
 *    copied fresh from the main checkout on every start, as before, and
 *    every other `.env*` file next to it (`.env.local`…) is copied when the
 *    worktree has none. A file the worktree already has and wtc did not
 *    put there is the user's: it is left alone.
 *
 * In both cases `localhost:<port>` values are pointed at this worktree's
 * ports, so a `DATABASE_URL` or `BASE_URL` reaches this stack, not the
 * main checkout's.
 */

export interface EnvSyncInput {
  repoRoot: string;
  wtPath: string;
  /** The git common directory (for `info/exclude`). */
  commonDir: string;
  targets: EnvTarget[];
  allocations: PortAllocation[];
  /** Rewrite `localhost:<port>` values (the config's `rewriteEnvPorts`, default true). */
  rewritePorts: boolean;
  /** Worktree-relative files wtc wrote on earlier starts (the registry's record). */
  managed?: readonly string[];
  /** Ports this stack held and had to leave (old → new): values still naming them are stale. */
  moved?: ReadonlyMap<number, number>;
}

export interface EnvDestination {
  target: EnvTarget;
  /** Absolute path wtc writes the target's keys to, or null when the target is skipped. */
  file: string | null;
  /** The target's env file is tracked, so `file` is its `.local` sibling. */
  sidecar: boolean;
  /** Values of the tracked target rewritten for this worktree (written with the keys). */
  extraEntries?: Record<string, string>;
  /**
   * False when the file was the user's before wtc added its block (their own
   * `.env.local`): wtc keeps its block there, but the file is not "wtc's".
   */
  owned?: boolean;
}

export interface EnvSyncResult {
  /** Where each target's keys go. */
  destinations: EnvDestination[];
  /** Worktree-relative files that are wtc's: copied or created by it. */
  written: string[];
  /** Worktree-relative files of the user's in which wtc only keeps its block. */
  blockOnly: string[];
  /** Tracked env file (absolute) → the `.local` sibling (absolute) that carries its rewritten values. */
  sidecars: Map<string, string>;
  /** What was done, for the user. */
  notes: string[];
  warnings: string[];
}

function rel(dir: string, name: string): string {
  return dir ? path.join(dir, name) : name;
}

/** Local env files (`.env`, `.env.*`, no templates) in a directory of the main checkout. */
function envFamily(repoRoot: string, dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir ? path.join(repoRoot, dir) : repoRoot);
  } catch {
    return [];
  }
  return names
    .filter(isLocalEnvFileName)
    .filter((name) => lstatQuiet(path.join(repoRoot, rel(dir, name)))?.isFile())
    .sort();
}

function noteRewrites(result: EnvSyncResult, file: string, keys: string[]): void {
  if (keys.length === 0) return;
  result.notes.push(`Pointed ${keys.join(", ")} in ${file} at this worktree's ports.`);
}

/** Rewrite the `localhost:<port>` values of an env file wtc put into the worktree, in place. */
function rewriteInPlace(input: EnvSyncInput, file: string, result: EnvSyncResult): void {
  if (!input.rewritePorts) return;
  // The branch may have turned a directory on the way into a symlink since wtc copied the file.
  if (parentPlacement(input.wtPath, path.relative(input.wtPath, file)) !== "inside") return;
  const content = fs.readFileSync(file, "utf-8");
  const rewritten = rewriteHostPorts(content, input.allocations, input.moved);
  const keys = Object.keys(rewritten.changed);
  if (keys.length === 0) return;
  fs.writeFileSync(file, rewritten.content, "utf-8");
  noteRewrites(result, path.relative(input.wtPath, file), keys);
}

/**
 * An untracked env file next to a target (`.env.local`…): copied from the
 * main checkout when the worktree has none. One wtc copied earlier is kept
 * and only has stale ports corrected; one the user put there is not touched.
 */
function bringLocalEnvFile(input: EnvSyncInput, relPath: string, result: EnvSyncResult): void {
  const src = path.join(input.repoRoot, relPath);
  const existing = lstatQuiet(path.join(input.wtPath, relPath));
  if (existing) {
    const managed = (input.managed ?? []).includes(relPath.split(path.sep).join("/"));
    if (managed && existing.isFile() && !isSameFile(src, path.join(input.wtPath, relPath))) {
      rewriteInPlace(input, path.join(input.wtPath, relPath), result);
      result.written.push(relPath);
    }
    return;
  }
  const dst = prepareWritablePath(input.wtPath, relPath, result.warnings, { label: `env file ${relPath}` });
  if (!dst || isSameFile(src, dst)) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  result.written.push(relPath);
  result.notes.push(`Copied ${relPath} from the main checkout.`);
  rewriteInPlace(input, dst, result);
}

/**
 * Copy the worktree's local env files and work out where each target's
 * keys go. Nothing wtc-specific (project name, ports, overrides) is
 * written yet: `injectEnvTargets` does that once the stack's compose files
 * are known.
 */
export function syncEnvFiles(input: EnvSyncInput): EnvSyncResult {
  const result: EnvSyncResult = { destinations: [], written: [], blockOnly: [], sidecars: new Map(), notes: [], warnings: [] };

  // Every env file of every target directory, asked of git in one call.
  const dirs = new Map<string, EnvTarget[]>();
  for (const target of input.targets) dirs.set(target.dir, [...(dirs.get(target.dir) ?? []), target]);
  const candidates = new Set<string>();
  for (const [dir, targets] of dirs) {
    for (const name of envFamily(input.repoRoot, dir)) candidates.add(rel(dir, name));
    for (const t of targets) {
      candidates.add(rel(dir, t.envFileName));
      candidates.add(rel(dir, `${t.envFileName}.local`));
    }
  }
  const tracked = trackedPaths(input.wtPath, [...candidates]);
  if (!tracked) {
    // Guessing "untracked" would overwrite the branch's own env files.
    throw new Error(
      `Could not ask git which env files ${input.wtPath} tracks ('git ls-files' failed there), so wtc wrote none. Check 'git -C ${input.wtPath} status'.`,
    );
  }
  const isTracked = (relPath: string) => tracked.has(path.normalize(relPath));

  for (const [dir, targets] of dirs) {
    const targetNames = new Set(targets.map((t) => t.envFileName));

    // 1. Untracked env files next to the target, where the worktree has none (the target itself comes in step 2).
    for (const name of envFamily(input.repoRoot, dir)) {
      const relPath = rel(dir, name);
      if (targetNames.has(name) || isTracked(relPath)) continue;
      bringLocalEnvFile(input, relPath, result);
    }

    // 2. The targets: copied fresh, unless the branch tracks them.
    for (const target of targets) {
      const relPath = rel(dir, target.envFileName);
      if (!isTracked(relPath)) {
        const envWarnings: string[] = [];
        const file = prepareEnvFile(input.repoRoot, input.wtPath, target, envWarnings);
        result.warnings.push(...envWarnings);
        if (!file && envWarnings.length === 0) {
          result.warnings.push(`No ${target.envFileName} (or .env.example) found for ${target.label}; skipped`);
        }
        if (file) rewriteInPlace(input, file, result);
        result.destinations.push({ target, file, sidecar: false });
      }
    }

    // 3. Tracked env files stay as the branch has them: what would change goes to `<file>.local`.
    const trackedFiles = new Set([
      ...envFamily(input.repoRoot, dir).map((name) => rel(dir, name)).filter(isTracked),
      ...targets.map((t) => rel(dir, t.envFileName)).filter(isTracked),
    ]);
    for (const relPath of trackedFiles) {
      const own = path.join(input.wtPath, relPath);
      const target = targets.find((t) => rel(dir, t.envFileName) === relPath);
      let changed: Record<string, string> = {};
      if (input.rewritePorts && lstatQuiet(own)?.isFile()) {
        changed = rewriteHostPorts(fs.readFileSync(own, "utf-8"), input.allocations, input.moved).changed;
      }
      const sidecarRel = `${relPath}.local`;
      if (!target && Object.keys(changed).length === 0) {
        // Nothing to say for this file any more: a block wtc wrote earlier must not keep overriding it.
        const stale = path.join(input.wtPath, sidecarRel);
        const managed = (input.managed ?? []).includes(sidecarRel.split(path.sep).join("/"));
        if (managed && !isTracked(sidecarRel) && lstatQuiet(stale)?.isFile()) {
          injectPortOverrides(stale, [], undefined, { root: input.wtPath });
          result.written.push(sidecarRel);
        }
        continue;
      }

      if (isTracked(sidecarRel)) {
        result.warnings.push(
          `${relPath} and ${sidecarRel} are both tracked by git, so wtc writes nothing for them: ` +
            `${target ? "this worktree's ports and project name are" : `${Object.keys(changed).join(", ")} still point${Object.keys(changed).length === 1 ? "s" : ""} at the main checkout's ports and`} not in an env file here.`,
        );
        if (target) result.destinations.push({ target, file: null, sidecar: true });
        continue;
      }
      // Whose file is it? One wtc copied or created is wtc's; one that was there
      // before is the user's, and wtc only keeps its block in it.
      const sidecarAbs = path.join(input.wtPath, sidecarRel);
      const before = lstatQuiet(sidecarAbs);
      const posixRel = sidecarRel.split(path.sep).join("/");
      const owned =
        !before || result.written.includes(sidecarRel) || (input.managed ?? []).includes(posixRel);
      // A symlink there (to the main checkout's file, say) is replaced by a regular
      // file, never written through: keep what it showed.
      let linked: string | null = null;
      if (before?.isSymbolicLink()) {
        try {
          linked = fs.readFileSync(sidecarAbs, "utf-8");
        } catch {
          linked = null;
        }
      }
      const sidecar = prepareWritablePath(input.wtPath, sidecarRel, result.warnings, { label: `env file ${sidecarRel}` });
      if (!sidecar) {
        if (target) result.destinations.push({ target, file: null, sidecar: true });
        continue;
      }
      if (!fs.existsSync(sidecar)) {
        fs.mkdirSync(path.dirname(sidecar), { recursive: true });
        fs.writeFileSync(sidecar, linked ?? "", "utf-8");
      }
      result.sidecars.set(own, sidecar);
      if (target) {
        result.destinations.push({ target, file: sidecar, sidecar: true, extraEntries: changed, owned });
      } else {
        // Not a target: its rewritten values are all that goes into the sibling.
        injectPortOverrides(sidecar, [], undefined, {
          root: input.wtPath,
          extraEntries: changed,
          extraOnlyIfAbsent: true,
        });
        (owned ? result.written : result.blockOnly).push(sidecarRel);
      }
      result.notes.push(
        `${relPath} is tracked by git, so wtc leaves it as it is and writes this worktree's values to ${sidecarRel}` +
          (Object.keys(changed).length > 0 ? ` (${Object.keys(changed).join(", ")})` : "") +
          `.`,
      );
    }
  }
  return result;
}

export interface EnvInjection {
  projectName: string;
  /** `COMPOSE_FILE` for the root target, when the stack's compose calls need one. */
  composeFile: string | null;
}

/**
 * Write wtc's keys — project name and compose file list (root target),
 * allocated ports, overrides — to each destination `syncEnvFiles` chose.
 * Returns the worktree-relative files written.
 */
export function injectEnvTargets(
  input: EnvSyncInput,
  synced: EnvSyncResult,
  injection: EnvInjection,
): { written: string[]; blockOnly: string[]; warnings: string[] } {
  const written: string[] = [];
  const blockOnly: string[] = [];
  const warnings: string[] = [];
  for (const dest of synced.destinations) {
    if (!dest.file) continue;
    const forCompose = dest.target.compose === true;
    const opts: InjectOptions = {
      projectName: injection.projectName,
      writeProjectName: forCompose,
      ...(forCompose && injection.composeFile ? { composeFile: injection.composeFile } : {}),
      root: input.wtPath,
      source: dest.sidecar ? undefined : (findEnvSource(input.repoRoot, dest.target) ?? undefined),
      ...(dest.extraEntries ? { extraEntries: dest.extraEntries, extraOnlyIfAbsent: true } : {}),
    };
    const outcome = injectPortOverrides(dest.file, input.allocations, dest.target.overrides, opts);
    warnings.push(...outcome.warnings);
    (dest.owned === false ? blockOnly : written).push(path.relative(input.wtPath, dest.file));
  }
  return { written, blockOnly, warnings };
}

const EXCLUDE_START = "# --- wtc: env files it writes in worktrees ---";
const EXCLUDE_END = "# --- end wtc ---";

/**
 * Keep files wtc created in a worktree out of `git status`: those git
 * neither tracks nor ignores there are listed in `.git/info/exclude` (the
 * repository's local ignore file, never committed; every worktree shares
 * it). Returns the paths added.
 */
export function excludeFromGit(commonDir: string, wtPath: string, rels: string[]): string[] {
  const candidates = [...new Set(rels.map((r) => r.split(path.sep).join("/")))];
  if (candidates.length === 0) return [];
  const tracked = trackedPaths(wtPath, candidates);
  if (!tracked) return [];
  const loose = candidates.filter((r) => !tracked.has(path.normalize(r)) && notIgnored(wtPath, r));
  if (loose.length === 0) return [];

  // Two starts may add their files at the same moment: one at a time.
  return withStateLock(commonDir, () => writeExcludes(commonDir, loose));
}

function writeExcludes(commonDir: string, loose: string[]): string[] {
  const file = path.join(commonDir, "info", "exclude");
  let content = "";
  try {
    content = fs.readFileSync(file, "utf-8");
  } catch {
    // No exclude file yet.
  }
  const start = content.indexOf(EXCLUDE_START);
  const end = start === -1 ? -1 : content.indexOf(EXCLUDE_END, start);
  const existing =
    start !== -1 && end !== -1
      ? content.slice(start + EXCLUDE_START.length, end).split("\n").map((l) => l.trim()).filter(Boolean)
      : [];
  const lines = [...new Set([...existing, ...loose.map((r) => `/${r}`)])];
  const block = [EXCLUDE_START, ...lines, EXCLUDE_END].join("\n");
  const next =
    start !== -1 && end !== -1
      ? content.slice(0, start) + block + content.slice(end + EXCLUDE_END.length)
      : (content && !content.endsWith("\n") ? content + "\n" : content) + block + "\n";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, next, "utf-8");
  return loose.filter((r) => !existing.includes(`/${r}`));
}

/** True only when git says the path is not ignored: `check-ignore` exits 1 (0: ignored; 128: an error). */
function notIgnored(wtPath: string, relPath: string): boolean {
  const result = spawnSync("git", ["-C", wtPath, "check-ignore", "-q", "--", relPath], {
    stdio: "ignore",
    windowsHide: true,
  });
  return result.status === 1;
}
