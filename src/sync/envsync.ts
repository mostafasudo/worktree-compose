import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isSameFile, lstatQuiet, parentPlacement, prepareWritablePath } from "../utils/paths.js";
import { withStateLock } from "../state/registry.js";
import { trackedPaths } from "./files.js";
import {
  findEnvSource,
  hasOverrideBlock,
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

/** The tracked env files a development stack reads: their worktree values also belong in `.env.local`. */
const DEVELOPMENT_ENV_FILES = new Set([".env", ".env.development", ".env.dev"]);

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
    for (const name of envFamily(input.repoRoot, dir)) candidates.add(rel(dir, `${name}.local`));
    candidates.add(rel(dir, ".env.local"));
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

    // 3. Tracked env files stay as the branch has them: what would change goes to
    //    `<file>.local`, and — where every tracked file agrees on a value — to
    //    `.env.local` as well, the file loaders read on top of every mode's.
    const trackedFiles = new Set([
      ...envFamily(input.repoRoot, dir).map((name) => rel(dir, name)).filter(isTracked),
      ...targets.map((t) => rel(dir, t.envFileName)).filter(isTracked),
    ]);
    /** What wtc writes into each file of this step, by worktree-relative path. */
    const pending = new Map<string, { entries: Record<string, string>; target?: EnvTarget; siblingOf: string[] }>();
    const want = (relPath: string) => {
      let entry = pending.get(relPath);
      if (!entry) pending.set(relPath, (entry = { entries: {}, siblingOf: [] }));
      return entry;
    };
    const votes = new Map<string, Set<string>>();
    for (const relPath of trackedFiles) {
      const own = path.join(input.wtPath, relPath);
      const target = targets.find((t) => rel(dir, t.envFileName) === relPath);
      let changed: Record<string, string> = {};
      if (input.rewritePorts && lstatQuiet(own)?.isFile()) {
        changed = rewriteHostPorts(fs.readFileSync(own, "utf-8"), input.allocations, input.moved).changed;
      }
      if (!target && Object.keys(changed).length === 0) continue;
      const sibling = want(`${relPath}.local`);
      Object.assign(sibling.entries, changed);
      if (target) sibling.target = target;
      sibling.siblingOf.push(relPath);
      // Only what development reads counts for `.env.local`: a test or production
      // file's value (a test database's URL) must not become everyone's.
      if (DEVELOPMENT_ENV_FILES.has(path.basename(relPath))) {
        for (const [key, value] of Object.entries(changed)) {
          votes.set(key, (votes.get(key) ?? new Set()).add(value));
        }
      }
    }
    // A key those files give different worktree values has no single value for
    // `.env.local`: it stays in the per-file siblings only.
    const agreed = Object.fromEntries(
      [...votes].filter(([, values]) => values.size === 1).map(([key, values]) => [key, [...values][0]]),
    );
    const localRel = rel(dir, ".env.local");
    let alsoLocal = false;
    if (Object.keys(agreed).length > 0 && !isTracked(localRel)) {
      const asTarget = result.destinations.find(
        (d) => d.file !== null && !d.sidecar && path.relative(input.wtPath, d.file) === localRel,
      );
      if (asTarget) {
        asTarget.extraEntries = { ...agreed, ...asTarget.extraEntries };
        alsoLocal = true;
      } else {
        const local = want(localRel);
        alsoLocal = local.siblingOf.length === 0;
        // As the sibling of a tracked `.env`, that file's own values come first.
        local.entries = { ...agreed, ...local.entries };
      }
    }

    for (const [fileRel, write] of pending) {
      const what = write.siblingOf.length > 0 ? write.siblingOf.join(" and ") : "the tracked env files";
      if (isTracked(fileRel)) {
        const keys = Object.keys(write.entries);
        result.warnings.push(
          `${what} and ${fileRel} are both tracked by git, so wtc writes nothing there: ` +
            `${write.target ? "this worktree's ports and project name are" : `${keys.join(", ")} still point${keys.length === 1 ? "s" : ""} at the main checkout's ports and`} not in an env file here.`,
        );
        if (write.target) result.destinations.push({ target: write.target, file: null, sidecar: true });
        continue;
      }
      // Whose file is it? One wtc copied or created is wtc's; one that was there
      // before is the user's, and wtc only keeps its block in it.
      const abs = path.join(input.wtPath, fileRel);
      const before = lstatQuiet(abs);
      const owned =
        !before || result.written.includes(fileRel) || (input.managed ?? []).includes(fileRel.split(path.sep).join("/"));
      // A symlink there (to the main checkout's file, say) is replaced by a regular
      // file, never written through: keep what it showed.
      let linked: string | null = null;
      if (before?.isSymbolicLink()) {
        try {
          linked = fs.readFileSync(abs, "utf-8");
        } catch {
          linked = null;
        }
      }
      const file = prepareWritablePath(input.wtPath, fileRel, result.warnings, { label: `env file ${fileRel}` });
      if (!file) {
        if (write.target) result.destinations.push({ target: write.target, file: null, sidecar: true });
        continue;
      }
      if (!fs.existsSync(file)) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, linked ?? "", "utf-8");
      }
      for (const tracked of write.siblingOf) result.sidecars.set(path.join(input.wtPath, tracked), file);
      if (write.target) {
        result.destinations.push({ target: write.target, file, sidecar: true, extraEntries: write.entries, owned });
      } else {
        injectPortOverrides(file, [], undefined, {
          root: input.wtPath,
          extraEntries: write.entries,
          extraOnlyIfAbsent: true,
        });
        (owned ? result.written : result.blockOnly).push(fileRel);
      }
    }
    for (const relPath of trackedFiles) {
      const write = pending.get(`${relPath}.local`);
      if (!write) continue;
      const keys = Object.keys(
        rewriteHostPorts(
          lstatQuiet(path.join(input.wtPath, relPath))?.isFile() && input.rewritePorts
            ? fs.readFileSync(path.join(input.wtPath, relPath), "utf-8")
            : "",
          input.allocations,
          input.moved,
        ).changed,
      );
      result.notes.push(
        `${relPath} is tracked by git, so wtc leaves it as it is and writes this worktree's values to ${relPath}.local` +
          (keys.length > 0 ? ` (${keys.join(", ")})` : "") +
          `.`,
      );
    }
    if (alsoLocal) {
      result.notes.push(
        `Also wrote ${Object.keys(agreed).join(", ")} to ${localRel}, which env loaders read on top of every mode's file.`,
      );
    }

    // A block wtc wrote on an earlier start, in a file it has nothing to say to any
    // more, must not keep overriding: clear it.
    const stale = [...[...trackedFiles].map((f) => `${f}.local`), localRel].filter(
      (f) => !pending.has(f) && !isTracked(f) && !result.destinations.some((d) => d.file === path.join(input.wtPath, f)),
    );
    for (const fileRel of new Set(stale)) {
      const abs = path.join(input.wtPath, fileRel);
      if (!lstatQuiet(abs)?.isFile() || parentPlacement(input.wtPath, fileRel) !== "inside") continue;
      if (!hasOverrideBlock(fs.readFileSync(abs, "utf-8"))) continue;
      injectPortOverrides(abs, [], undefined, { root: input.wtPath });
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
