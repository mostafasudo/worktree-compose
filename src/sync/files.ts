import fs from "node:fs";
import path from "node:path";
import {
  escapesRoot,
  isSameFile,
  lstatQuiet,
  parentPlacement,
  prepareWritablePath,
  realPath,
  resolveInside,
} from "../utils/paths.js";
import { runSafe } from "../utils/exec.js";
import type { ComposeFile } from "../compose/types.js";

/**
 * One sync pass: main checkout → worktree. Every write goes through
 * `prepareWritablePath`, so nothing is written through a symlink the
 * worktree's branch planted (`infra -> /etc`, `compose.yaml -> ~/.bashrc`),
 * and nothing in the worktree is ever removed recursively.
 */
interface SyncRun {
  repoRoot: string;
  wtPath: string;
  warnings: string[];
  /** Copy only what the worktree does not have: an existing file is never replaced. */
  missingOnly?: boolean;
  /** Repo-relative paths copied in this pass (files; a directory once, with a trailing `/`). */
  copied?: string[];
}

/** Name of the file listing untracked files every new worktree should get (gitignore syntax). */
export const WORKTREE_INCLUDE_FILE = ".worktreeinclude";

/** A directory wtc copies on its own account only when it is this small: larger ones are data, not config. */
const AUTO_DIR_MAX_FILES = 2000;
const AUTO_DIR_MAX_BYTES = 200 * 1024 * 1024;

/**
 * Copy a file's content. Asks for a copy-on-write clone (APFS, btrfs, XFS),
 * which costs no time or space however large the file; other filesystems
 * fall back to a plain copy.
 */
function cloneFile(src: string, dst: string): void {
  fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
}

/**
 * The paths among `rels` that git tracks in `dir` (for a directory: the
 * tracked files under it). Null when git cannot be asked.
 *
 * On a case-insensitive filesystem a compose file may spell a path in
 * another case than git tracks it (`dockerfile.dev` for `Dockerfile.dev`):
 * it is still the tracked file, so git is asked case-insensitively and a
 * match that is the same file on disk counts, under the spelling asked for.
 */
export function trackedPaths(dir: string, rels: string[]): Set<string> | null {
  if (rels.length === 0) return new Set();
  const out = runSafe(
    "git",
    ["-C", dir, "ls-files", "-z", "--", ...rels.map((rel) => `:(icase,literal)${rel.split(path.sep).join("/")}`)],
    { trim: false },
  );
  if (out === null) return null;
  const tracked = out.split("\0").filter(Boolean).map((p) => path.normalize(p));
  const result = new Set(tracked);
  const asked = rels.map((rel) => path.normalize(rel).replace(new RegExp(`\\${path.sep}+$`), ""));
  for (const t of tracked) {
    const lower = t.toLowerCase();
    for (const rel of asked) {
      if (rel === t) continue;
      const relLower = rel.toLowerCase();
      if (lower === relLower) {
        if (isSameFile(path.join(dir, rel), path.join(dir, t))) result.add(rel);
      } else if (lower.startsWith(relLower + path.sep)) {
        const prefix = t.slice(0, rel.length);
        if (prefix !== rel && isSameFile(path.join(dir, rel), path.join(dir, prefix))) {
          result.add(rel + t.slice(rel.length));
        }
      }
    }
  }
  return result;
}

/**
 * The untracked files at or under `rel` in `dir` (ignored ones included),
 * relative to `dir`. Null when git cannot be asked.
 */
export function untrackedUnder(dir: string, rel: string): string[] | null {
  const out = runSafe(
    "git",
    ["-C", dir, "ls-files", "--others", "-z", "--", `:(literal)${rel.split(path.sep).join("/")}`],
    { trim: false },
  );
  if (out === null) return null;
  return out.split("\0").filter(Boolean).map((p) => path.normalize(p));
}

/** True when git tracks `rel` in `dir`, or (for a directory) anything under it. */
function tracksAny(tracked: Set<string> | null, rel: string): boolean {
  if (!tracked) return false;
  const norm = path.normalize(rel);
  if (tracked.has(norm)) return true;
  const prefix = norm.endsWith(path.sep) ? norm : norm + path.sep;
  for (const t of tracked) if (t.startsWith(prefix)) return true;
  return false;
}

/**
 * Make `rel` in the worktree a symlink carrying the same target as in main.
 * Symlinks are recreated, never followed: following one could copy files
 * from anywhere on disk (e.g. `secrets -> ~/.ssh`) into a worktree.
 *
 * - nothing there → create the link;
 * - a symlink with the same target → leave it (no-op);
 * - a symlink with another target, or a file → unlink (never recursive), link;
 * - a real directory → leave it with a warning: it may hold the worktree's
 *   own data (0.2 copied a symlinked sync entry as a real directory).
 */
function copySymlink(run: SyncRun, rel: string): void {
  const target = fs.readlinkSync(path.join(run.repoRoot, rel));
  const existing = lstatQuiet(path.join(run.wtPath, rel));
  if (existing?.isSymbolicLink() && fs.readlinkSync(path.join(run.wtPath, rel)) === target) return;
  if (existing && run.missingOnly) return;
  if (existing?.isDirectory()) {
    run.warnings.push(
      `Skipping sync of ${rel}: it is a symlink in the main checkout but a directory in the worktree. Remove the worktree's directory yourself to resync.`,
    );
    return;
  }
  const dst = prepareWritablePath(run.wtPath, rel, run.warnings, {
    label: `sync of ${rel}`,
    warnReplace: false,
  });
  if (!dst) return;
  // A symlink or special file is already gone; a regular file is replaced too.
  if (lstatQuiet(dst)) fs.unlinkSync(dst);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.symlinkSync(target, dst);
}

function copyFile(run: SyncRun, rel: string): void {
  const src = path.join(run.repoRoot, rel);
  if (!fs.existsSync(src)) return;
  if (run.missingOnly) {
    const existing = lstatQuiet(path.join(run.wtPath, rel));
    // An empty directory where a file belongs is what the engine leaves when it
    // starts a container whose bind-mounted file is missing: make room for the file.
    if (existing?.isDirectory() && fs.readdirSync(path.join(run.wtPath, rel)).length === 0) {
      if (parentPlacement(run.wtPath, rel) !== "inside") return;
      fs.rmdirSync(path.join(run.wtPath, rel));
    } else if (existing) {
      return;
    }
  }
  const dst = prepareWritablePath(run.wtPath, rel, run.warnings, { label: `sync of ${rel}` });
  if (!dst) return;
  if (isSameFile(src, dst)) {
    run.warnings.push(`Skipping sync of ${rel}: it is the main checkout's own file.`);
    return;
  }
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    cloneFile(src, dst);
  } catch (err) {
    // What wtc copies unasked must never stop a start: say so and go on.
    if (!run.missingOnly) throw err;
    run.warnings.push(`Could not copy ${rel} from the main checkout: ${(err as Error).message}`);
    return;
  }
  run.copied?.push(rel);
}

/** Copy one entry: directories recurse, symlinks are recreated, special files skipped. */
function copyEntry(run: SyncRun, rel: string): void {
  const stat = fs.lstatSync(path.join(run.repoRoot, rel), { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    copySymlink(run, rel);
  } else if (stat.isDirectory()) {
    copyDir(run, rel);
  } else if (stat.isFile()) {
    copyFile(run, rel);
  }
  // Sockets, FIFOs and devices are skipped: copying them blocks or fails.
}

/** Merge a main directory into the worktree's (never replacing a file the worktree has there). */
function copyDir(run: SyncRun, rel: string): void {
  const existing = lstatQuiet(path.join(run.wtPath, rel));
  if (existing?.isFile()) {
    run.warnings.push(`Skipping sync of ${rel}: the worktree has a file there, not a directory.`);
    return;
  }
  if (existing?.isDirectory()) {
    if (parentPlacement(run.wtPath, rel) !== "inside") {
      run.warnings.push(
        `Skipping sync of ${rel}: it resolves outside the worktree (through a symlinked directory); wtc does not write there.`,
      );
      return;
    }
  } else {
    // Missing, or a symlink / special file (unlinked, not followed).
    const dst = prepareWritablePath(run.wtPath, rel, run.warnings, { label: `sync of ${rel}` });
    if (!dst) return;
    fs.mkdirSync(dst, { recursive: true });
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(run.repoRoot, rel), { withFileTypes: true });
  } catch (err) {
    if (!run.missingOnly) throw err;
    run.warnings.push(`Could not read ${rel} in the main checkout: ${(err as Error).message}`);
    return;
  }
  for (const entry of entries) {
    copyEntry(run, path.join(rel, entry.name));
  }
}

/** Remote build contexts (`https://…`, `git@…`) have no local Dockerfile. */
function isRemoteContext(context: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(context) || context.startsWith("git@");
}

export function getDockerfiles(
  composeFile: ComposeFile,
  repoRoot: string,
): string[] {
  const files: string[] = [];

  for (const svc of composeFile.services) {
    if (!svc.build || svc.build.inline) continue;
    const context = svc.build.context ?? ".";
    if (isRemoteContext(context)) continue;
    const dockerfile = svc.build.dockerfile ?? "Dockerfile";
    // Build contexts are relative to the file that declared the service, which
    // may be an included file rather than the root compose file. `resolve`
    // (not `join`) keeps absolute dockerfile paths absolute.
    const resolvedDir = path.resolve(path.dirname(svc.sourcePath), context);
    const fullPath = path.resolve(resolvedDir, dockerfile);
    const rel = path.relative(repoRoot, fullPath);
    if (rel === "" || escapesRoot(rel)) continue;
    files.push(rel);
  }

  return [...new Set(files)];
}

/**
 * Repo-relative paths of the `sync` entries that stay inside the repo, plus a
 * warning for each entry that is absolute or escapes it (`../secrets`).
 */
export function resolveSyncEntries(
  repoRoot: string,
  entries: string[] | undefined,
): { entries: string[]; warnings: string[] } {
  const ok: string[] = [];
  const warnings: string[] = [];
  for (const entry of entries ?? []) {
    const abs = resolveInside(repoRoot, entry);
    if (!abs) {
      warnings.push(
        `Skipping sync entry "${entry}": it must be a path inside the repository.`,
      );
      continue;
    }
    ok.push(path.relative(repoRoot, abs));
  }
  return { entries: ok, warnings };
}

/** Files a database keeps its data in. */
const DATA_FILE = /\.(sqlite3?|db|mdb)(-wal|-shm|-journal)?$/i;
/** Entries that mark a directory as a database's data directory. */
const DATA_MARKERS = new Set([
  "PG_VERSION",
  "postmaster.pid",
  "ibdata1",
  "WiredTiger",
  "appendonly.aof",
  "appendonlydir",
  "dump.rdb",
  "nodes",
]);
/** Mount points under which containers keep state. */
const DATA_TARGET = /^\/var\/lib\/|(^|\/)(data|db|pgdata)(\/|$)/i;

/**
 * Whether an untracked bind-mount source is a service's data rather than
 * its configuration: a database file, a directory that holds one, or a
 * directory mounted where containers keep state (`/var/lib/…`, `…/data`).
 * Data is never copied unasked: a copy taken while the main checkout's
 * stack writes to it is not a consistent one, and an isolated stack is
 * meant to start with its own.
 */
export function looksLikeData(abs: string, targets: readonly string[] = []): boolean {
  const stat = lstatQuiet(abs);
  if (!stat) return false;
  if (stat.isFile()) return DATA_FILE.test(path.basename(abs));
  if (!stat.isDirectory()) return false;
  if (targets.some((t) => DATA_TARGET.test(t))) return true;
  try {
    return fs.readdirSync(abs).some((name) => DATA_MARKERS.has(name) || DATA_FILE.test(name));
  } catch {
    return false;
  }
}

/** Files and total size under `dir` stay within the limits; false also when it cannot be read. */
function smallDirectory(dir: string): boolean {
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files++;
        bytes += fs.statSync(full).size;
        if (files > AUTO_DIR_MAX_FILES || bytes > AUTO_DIR_MAX_BYTES) return false;
      }
    }
  }
  return true;
}

/**
 * Host paths inside the repository that the stack reads and that only git
 * could have put into a worktree: bind-mount sources, `env_file` entries,
 * and the files of top-level `secrets:` / `configs:`. Repo-relative.
 */
export function stackHostPaths(composeFile: ComposeFile, repoRoot: string): string[] {
  return [...stackHostMounts(composeFile, repoRoot).keys()];
}

/** The same paths, each with the container paths it is bind-mounted at (none for an `env_file` or a secret). */
export function stackHostMounts(composeFile: ComposeFile, repoRoot: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  // The compose file's paths are resolved against its real directory.
  const root = realPath(repoRoot);
  const add = (abs: string, target?: string) => {
    const rel = path.relative(root, abs);
    if (rel === "" || escapesRoot(rel)) return;
    out.set(rel, [...(out.get(rel) ?? []), ...(target ? [target] : [])]);
  };
  for (const svc of composeFile.services) {
    for (const bind of svc.binds ?? []) add(bind.source, bind.target);
    const baseDir = svc.baseDir ?? path.dirname(svc.sourcePath);
    for (const envFile of svc.envFile ?? []) {
      if (!envFile.includes("$")) add(path.resolve(baseDir, envFile));
    }
  }
  for (const file of composeFile.fileSources ?? []) add(file);
  return out;
}

/**
 * Untracked paths of the main checkout that `.worktreeinclude` lists
 * (gitignore syntax; a wholly matching directory comes back once, with a
 * trailing `/`). Empty without that file.
 */
export function worktreeIncludePaths(repoRoot: string): string[] {
  const file = path.join(repoRoot, WORKTREE_INCLUDE_FILE);
  if (!fs.existsSync(file)) return [];
  const out = runSafe(
    "git",
    ["-C", repoRoot, "ls-files", "--others", "--ignored", `--exclude-from=${file}`, "--directory", "-z"],
    { trim: false },
  );
  return (out ?? "").split("\0").filter(Boolean);
}

export interface NeededFile {
  /** Repo-relative path in the main checkout. */
  rel: string;
  /** Why wtc copies it: a service reads it, or `.worktreeinclude` lists it. */
  reason: "stack" | "include";
  /** A directory too large to copy unasked (only for `stack` paths). */
  tooLarge?: boolean;
  /** A service's data, not its configuration (only for `stack` paths): never copied unasked. */
  data?: boolean;
  /**
   * For a directory git tracks in part (a `certs/` with a tracked `.gitkeep`
   * and untracked certificates): its untracked files, the only ones a
   * worktree lacks.
   */
  files?: string[];
}

/**
 * Untracked files of the main checkout a worktree needs and git cannot
 * give it: what the stack reads (see `stackHostPaths`) and what
 * `.worktreeinclude` lists. Tracked paths are left out: the worktree's
 * branch has its own copy.
 */
export function neededUntrackedFiles(repoRoot: string, composeFile: ComposeFile): NeededFile[] {
  const out = new Map<string, NeededFile>();
  const mounts = stackHostMounts(composeFile, repoRoot);
  const stackPaths = [...mounts.keys()].filter((rel) => lstatQuiet(path.join(repoRoot, rel)));
  const tracked = trackedPaths(repoRoot, stackPaths);
  for (const rel of stackPaths) {
    // Without git's answer nothing is copied unasked.
    if (!tracked) continue;
    const abs = path.join(repoRoot, rel);
    const isDir = lstatQuiet(abs)?.isDirectory() === true;
    let files: string[] | undefined;
    if (tracksAny(tracked, rel)) {
      // A tracked file is the branch's own. A directory git tracks in part
      // still has files only the main checkout has.
      if (!isDir) continue;
      const untracked = untrackedUnder(repoRoot, rel);
      if (!untracked || untracked.length === 0) continue;
      files = untracked;
    }
    if (looksLikeData(abs, mounts.get(rel))) {
      out.set(rel, { rel, reason: "stack", data: true });
      continue;
    }
    const tooLarge = isDir && !smallDirectory(abs);
    out.set(rel, { rel, reason: "stack", ...(tooLarge ? { tooLarge } : {}), ...(files ? { files } : {}) });
  }
  for (const entry of worktreeIncludePaths(repoRoot)) {
    const rel = path.normalize(entry.replace(/\/$/, ""));
    if (rel && !escapesRoot(rel)) out.set(rel, { rel, reason: "include" });
  }
  return [...out.values()];
}

export interface SyncResult {
  /** Skipped entries and destinations wtc refused to write or replaced, with the reason. */
  warnings: string[];
  /** Untracked files the worktree lacked and wtc copied from the main checkout (repo-relative). */
  copied: string[];
  /** Directories a service bind-mounts that are too large to copy unasked. */
  tooLarge: string[];
  /** Bind-mounted paths that hold a service's data: the worktree starts without them. */
  data: string[];
}

/**
 * Bring a worktree's untracked infrastructure up to date with the main
 * checkout's, never touching what the worktree's branch tracks:
 *
 * - compose files (with includes) and Dockerfiles are copied only where the
 *   worktree has none, or its copy is not tracked by git there (a local,
 *   ignored file). A tracked one is the branch's own: the stack runs it as
 *   the branch has it, so a branch can change its compose file or Dockerfile;
 * - `sync` entries are copied as asked, replacing what is there;
 * - untracked files the stack reads (bind-mount sources, `env_file`s,
 *   secret and config files) and the ones `.worktreeinclude` lists are
 *   copied where the worktree lacks them — never over an existing file,
 *   never into a directory the worktree already has, and never a service's
 *   data (see `looksLikeData`).
 */
export function syncWorktreeFiles(
  repoRoot: string,
  wtPath: string,
  composeFile: ComposeFile,
  extraSync?: string[],
): SyncResult {
  const { entries, warnings } = resolveSyncEntries(repoRoot, extraSync);
  const result: SyncResult = { warnings, copied: [], tooLarge: [], data: [] };
  // Copying the main checkout onto itself would at best do nothing.
  if (isSameFile(repoRoot, wtPath)) {
    warnings.push(`Skipping file sync: ${wtPath} is the main checkout itself.`);
    return result;
  }
  const run: SyncRun = { repoRoot, wtPath, warnings };

  const infra = [
    ...composeFile.sourceFiles.map((src) => path.relative(repoRoot, src)).filter((rel) => rel !== "" && !escapesRoot(rel)),
    ...getDockerfiles(composeFile, repoRoot),
  ];
  const ownInfra = trackedPaths(wtPath, infra);
  for (const rel of new Set(infra)) {
    // When git cannot say, an existing file is left alone: never overwrite what may be the branch's.
    const own = ownInfra ? ownInfra.has(path.normalize(rel)) : lstatQuiet(path.join(wtPath, rel)) !== undefined;
    if (!own) copyFile(run, rel);
  }

  for (const rel of entries) {
    copyEntry(run, rel);
  }

  // What wtc copies unasked never stops a start: a path it cannot read or write
  // (a directory the engine created as root) is said, and the rest goes on.
  const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));
  const missing: SyncRun = { repoRoot, wtPath, warnings, missingOnly: true, copied: [] };
  let neededFiles: ReturnType<typeof neededUntrackedFiles> = [];
  try {
    neededFiles = neededUntrackedFiles(repoRoot, composeFile);
  } catch (err) {
    warnings.push(`Could not work out which untracked files the stack reads: ${reason(err)}`);
  }
  for (const needed of neededFiles) {
    if (entries.includes(needed.rel)) continue;
    try {
      const present = lstatQuiet(path.join(wtPath, needed.rel));
      if (needed.data || needed.tooLarge) {
        if (!present) (needed.data ? result.data : result.tooLarge).push(needed.rel);
        continue;
      }
      // A directory in which the worktree has untracked files of its own is the
      // worktree's: nothing is merged into it. One that holds only what the branch
      // tracks (a `.gitkeep`), or nothing (what the engine leaves for a missing
      // bind mount), still lacks the main checkout's untracked files.
      if (present?.isDirectory() && lstatQuiet(path.join(repoRoot, needed.rel))?.isDirectory()) {
        const own = untrackedUnder(wtPath, needed.rel);
        if (!own || own.length > 0) continue;
      }
      const before = missing.copied!.length;
      if (needed.files) {
        for (const file of needed.files) copyEntry(missing, file);
      } else {
        copyEntry(missing, needed.rel);
      }
      // A directory is reported once, however many files went into it.
      if (missing.copied!.length > before && lstatQuiet(path.join(repoRoot, needed.rel))?.isDirectory()) {
        missing.copied!.splice(before, missing.copied!.length - before, `${needed.rel}/`);
      }
    } catch (err) {
      warnings.push(`Could not copy ${needed.rel} from the main checkout: ${reason(err)}`);
    }
  }
  result.copied = missing.copied!;
  return result;
}
