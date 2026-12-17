import fs from "node:fs";
import path from "node:path";
import { CommandError, runAsync } from "../utils/exec.js";
import { composeArgs, composeBin } from "../compose/engine.js";
import {
  composeFileValue,
  composePathSeparator,
  envFileComposeFile,
  envFileValue,
  findUserOverride,
  isUserComposeFile,
  isWtcComposeFile,
  extrasAreEmpty,
  overridePath,
  remapCandidates,
  remapIsEmpty,
  renderOverride,
  withoutUserOverride,
  writeOverride,
} from "../compose/override.js";
import { allocationEnv, portsByLabel, resolveWorktreePorts } from "../ports/allocate.js";
import { peekState, stateFile, withStateLock, writeState } from "../state/registry.js";
import { extractPortMappings } from "../ports/extract.js";
import { parseComposeFiles } from "../compose/parse.js";
import { samePath } from "../git/worktree.js";
import { COMPOSE_FILE_VAR, PROJECT_NAME_VAR } from "../sync/env.js";
import type { RunResult } from "../utils/exec.js";
import type { ComposeEngine } from "../compose/engine.js";
import type { OverrideExtras, RemapTargets } from "../compose/override.js";
import type { StateFile } from "../state/registry.js";
import type { ComposeFile } from "../compose/types.js";
import type { PortAllocation, PortMapping } from "../ports/types.js";
import type { Reporter } from "../utils/log.js";
import type { WtcContext } from "../context.js";
import type { CoreIo } from "./types.js";

/** Variables for a compose call, over the process environment; `undefined` removes one. */
export type ComposeCallEnv = Record<string, string | undefined>;

/**
 * Process environment for a compose call on a worktree stack: the project
 * name plus every allocated port, so `${VAR}` interpolation resolves to the
 * worktree's ports no matter which env filename is configured — and the
 * stack's `COMPOSE_FILE` when wtc remaps hardcoded settings at runtime,
 * with the separator it was joined with (both beat a `.env` that says
 * otherwise). Without one, an inherited `COMPOSE_FILE` that wtc wrote (a
 * worktree's `.env` exported by direnv or similar) is removed: it names
 * another stack's files, or an override that is gone.
 */
export function composeEnv(
  project: string,
  allocations: PortAllocation[],
  composeFile: string | null = null,
  commonDir?: string,
  roots: readonly string[] = [],
): ComposeCallEnv {
  const inherited = process.env[COMPOSE_FILE_VAR];
  const files = composeFile
    ? { [COMPOSE_FILE_VAR]: composeFile, COMPOSE_PATH_SEPARATOR: composePathSeparator() }
    : commonDir && inherited && isWtcComposeFile(inherited, commonDir, roots)
      ? { [COMPOSE_FILE_VAR]: undefined }
      : {};
  return { [PROJECT_NAME_VAR]: project, ...allocationEnv(allocations), ...files };
}

export interface StackTarget {
  project: string;
  index: number;
  /** Directory compose runs in: the worktree, or the main checkout for an orphan. */
  dir: string;
}

export interface PreparedStack {
  /** The stack's ports, remapped hardcoded ones included. */
  allocations: PortAllocation[];
  /** `COMPOSE_FILE` for the stack's compose calls when wtc's override applies, else null. */
  composeFile: string | null;
  /** Hardcoded settings left as they are in this directory, and why. */
  warnings: string[];
  /** The compose file the stack runs, as wtc read it. */
  view: StackView;
}

/**
 * The compose file a stack runs, as wtc reads it. A worktree runs its own
 * compose file — the branch may add a service, change a port or a
 * Dockerfile — so ports and remapping come from that file, not from the
 * main checkout's, whenever the two differ.
 */
export interface StackView {
  composeFile: ComposeFile;
  portMappings: PortMapping[];
  /** What wtc can remap for it, before the directory's own compose override counts; null for nothing. */
  remap: RemapTargets | null;
  /** The directory's compose file differs from the main checkout's. */
  own: boolean;
  /** Hardcoded settings of this compose file that are left alone, and why. */
  warnings: string[];
}

const viewCache = new WeakMap<WtcContext, Map<string, StackView>>();

/** Paths of the stack's compose files in `dir`, mirroring the main checkout's (root file first). */
export function composeFilesIn(ctx: WtcContext, dir: string): string[] {
  return ctx.composeRoots.map((file) => path.join(dir, path.relative(ctx.repoRoot, file)));
}

/** The directory of the stack's first compose file in `dir`: where compose looks for its own override file. */
export function composeDirIn(ctx: WtcContext, dir: string): string {
  return path.dirname(composeFilesIn(ctx, dir)[0]);
}

/** Directories the main checkout's own stack may run from: its root, and its compose file's directory. */
export function mainStackDirs(ctx: WtcContext): string[] {
  return [...new Set([ctx.repoRoot, path.dirname(ctx.composeFile.composePath)])];
}

/** Compose projects of this repository's worktree stacks (never the main checkout's). */
export function worktreeProjects(ctx: WtcContext): Set<string> {
  return new Set([...ctx.worktrees, ...ctx.orphans, ...ctx.unavailable].map((w) => w.project));
}

/** True when a compose source file of the main checkout exists in `dir` with other content. */
function composeDiffers(ctx: WtcContext, dir: string): boolean {
  for (const file of ctx.composeFile.sourceFiles) {
    const rel = path.relative(ctx.repoRoot, file);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    let own: Buffer;
    try {
      own = fs.readFileSync(path.join(dir, rel));
    } catch {
      continue; // missing in the worktree: start copies the main checkout's
    }
    if (!own.equals(fs.readFileSync(file))) return true;
  }
  return false;
}

/** The stack's services as its compose file declares them (the main checkout's when the directory's is unreadable). */
export function declaredServices(ctx: WtcContext, dir: string): ComposeFile["services"] {
  try {
    return stackView(ctx, dir).composeFile.services;
  } catch {
    return ctx.composeFile.services;
  }
}

export function stackView(ctx: WtcContext, dir: string): StackView {
  const base: StackView = {
    composeFile: ctx.composeFile,
    portMappings: ctx.portMappings,
    remap: ctx.remap,
    own: false,
    warnings: [],
  };
  if (!ctx.hasComposeFile || samePath(dir, ctx.repoRoot)) return base;
  let cache = viewCache.get(ctx);
  if (!cache) viewCache.set(ctx, (cache = new Map()));
  const key = path.resolve(dir);
  const cached = cache.get(key);
  if (cached) return cached;

  let view = base;
  const files = composeFilesIn(ctx, dir);
  if (fs.existsSync(files[0]) && composeDiffers(ctx, dir)) {
    const composeFile = parseComposeFiles(files);
    const portMappings = [
      ...extractPortMappings(composeFile.services).filter((m) => !ctx.sharedServices.has(m.serviceName)),
      ...ctx.hostPortMappings,
    ];
    let remap: RemapTargets | null = null;
    const warnings: string[] = [];
    if (ctx.canRemap()) {
      // The worktree's own compose override is taken into account by `stackRemap`.
      const candidates = remapCandidates(composeFile, portMappings);
      remap = remapIsEmpty(candidates.targets) ? null : candidates.targets;
      warnings.push(...candidates.skipped);
    }
    view = { composeFile, portMappings, remap, own: true, warnings };
  }
  cache.set(key, view);
  return view;
}

/** Forget what was read from `dir`'s compose file (after a sync rewrote it). */
export function resetStackView(ctx: WtcContext, dir: string): void {
  viewCache.get(ctx)?.delete(path.resolve(dir));
}

/**
 * What wtc remaps for a stack run from `dir`, without writing anything: the
 * compose file's targets minus what the directory's own compose override
 * sets for a service — or nothing when its `.env` sets `COMPOSE_FILE` or
 * `COMPOSE_PATH_SEPARATOR` (a worktree's unmanaged `.env`, with a custom
 * envFile; the repository's own settings were checked with the context).
 */
export function stackRemap(
  ctx: WtcContext,
  dir: string,
  project: string,
  view: StackView = stackView(ctx, dir),
): { targets: RemapTargets | null; warnings: string[] } {
  if (!view.remap) return { targets: null, warnings: [] };
  const separator = separatorConflicts(dir);
  if (
    separator ||
    isUserComposeFile(envFileComposeFile(path.join(dir, ".env")), ctx.repo.commonDir, ctx.customComposeRoots)
  ) {
    return {
      targets: null,
      warnings: [
        `${project}: its .env sets ${separator ? "COMPOSE_PATH_SEPARATOR" : "COMPOSE_FILE"}, so wtc does not remap hardcoded ports or container_name for it.`,
      ],
    };
  }
  const { targets, warnings } = withoutUserOverride(view.remap, composeDirIn(ctx, dir));
  return { targets: remapIsEmpty(targets) ? null : targets, warnings };
}

/** Whether `dir`'s `.env` sets a `COMPOSE_PATH_SEPARATOR` that would split wtc's list differently. */
function separatorConflicts(dir: string): boolean {
  const separator = envFileValue(path.join(dir, ".env"), "COMPOSE_PATH_SEPARATOR");
  return !!separator && separator !== composePathSeparator();
}

/** Host ports a stack keeps as written: hardcoded ones wtc does not move, ranges whole. */
function keptHostPorts(mappings: PortMapping[], moving: PortMapping[]): Set<number> {
  const moved = new Set(moving);
  const kept = new Set<number>();
  for (const m of mappings) {
    if (m.envVar !== null || moved.has(m)) continue;
    for (let p = m.defaultPort; p <= (m.rangeEnd ?? m.defaultPort); p++) kept.add(p);
  }
  return kept;
}

/** Where a stack's ports come from besides its compose file. */
export interface PortSources {
  /** Ports the stack already holds, by label (its registry record). */
  recorded?: Record<string, number>;
  /** Ports the repository's other stacks hold. */
  others: ReadonlySet<number>;
}

/** The registry's ports as the context read them (a snapshot). */
export function portSources(ctx: WtcContext, project: string): PortSources {
  const others = new Set<number>();
  let recorded: Record<string, number> | undefined;
  for (const r of [...ctx.worktrees, ...ctx.orphans, ...ctx.unavailable]) {
    if (r.project === project) recorded = r.ports;
    else for (const p of Object.values(r.ports ?? {})) others.add(p);
  }
  return { recorded, others };
}

export interface StackPortOptions {
  view?: StackView;
  /** Host ports found busy: nothing is allocated on them. */
  blocked?: ReadonlySet<number>;
  /** Defaults to the context's snapshot of the registry. */
  sources?: PortSources;
}

/**
 * The stack's ports: every variable, plus each hardcoded port in `targets`
 * that can move. A port the stack already holds (its registry record)
 * stays; a new one starts from the formula and moves past ports another
 * stack holds, ports this stack publishes as written, and `blocked` ones.
 * Returns the targets actually remapped and a warning for each hardcoded
 * port left as it is.
 */
export function stackAllocations(
  ctx: WtcContext,
  target: StackTarget,
  targets: RemapTargets | null,
  opts: StackPortOptions = {},
): { allocations: PortAllocation[]; targets: RemapTargets | null; warnings: string[] } {
  const view = opts.view ?? stackView(ctx, target.dir);
  const sources = opts.sources ?? portSources(ctx, target.project);
  const resolve = (moving: PortMapping[]) =>
    resolveWorktreePorts(view.portMappings, target.index, ctx.portStride, moving, {
      recorded: sources.recorded,
      taken: new Set([...sources.others, ...(opts.blocked ?? []), ...keptHostPorts(view.portMappings, moving)]),
    });
  if (!targets) return { allocations: resolve([]), targets: null, warnings: [] };

  // A hardcoded port with nowhere to move stays, and is then one the stack
  // publishes as written — which the others must stay clear of: repeat
  // until nothing more has to stay.
  const stays = new Map<number, string>();
  let moving = targets.ports;
  let allocations = resolve(moving);
  for (let changed = true; changed; ) {
    changed = false;
    for (const m of moving) {
      if (allocations.some((a) => a.defaultPort === m.defaultPort)) continue;
      stays.set(
        m.defaultPort,
        `Service "${m.serviceName}": hardcoded host port ${m.defaultPort} has no free port to move to in worktree ${target.index} (ports end at 65535), so it stays ${m.defaultPort}.`,
      );
      changed = true;
    }
    if (changed) {
      moving = moving.filter((m) => !stays.has(m.defaultPort));
      allocations = resolve(moving);
    }
  }
  if (stays.size === 0) return { allocations, targets, warnings: [] };
  const remaining = { ...targets, ports: moving };
  return {
    allocations,
    targets: remapIsEmpty(remaining) ? null : remaining,
    warnings: [...stays.values()],
  };
}

/** Ports published by this stack's running containers, and by every other running container. */
function enginePorts(ctx: WtcContext, project: string): { own: Set<number>; others: Set<number> } {
  const own = new Set<number>();
  const others = new Set<number>();
  for (const c of ctx.stacks?.containers() ?? []) {
    for (const port of c.hostPorts) (c.project === project ? own : others).add(port);
  }
  for (const port of own) others.delete(port);
  return { own, others };
}

const HELD_PORT_RECHECKS = 3;
const HELD_PORT_RECHECK_MS = 250;

export interface AssignedPorts {
  /** Host ports found taken: pass them to `prepareStack`, which then allocates the same ports. */
  blocked: ReadonlySet<number>;
  /** Ports the stack held that had to move, because something else took them meanwhile. */
  moved: { label: string; from: number; to: number }[];
}

/**
 * Settle a stack's host ports before it starts, and record them. A port the
 * stack already holds stays, unless the stack is not running and something
 * else has taken it; a new port starts from the formula and moves past
 * whatever is taken — by another stack of this repository (the registry),
 * by any running container, or by a process listening on the host.
 *
 * The choice is made and recorded under the registry lock, against the
 * registry as it is at that moment, so two `wtc start` runs in different
 * worktrees never settle on the same port. Probing the host happens
 * outside the lock.
 */
export async function assignStackPorts(
  ctx: WtcContext,
  target: StackTarget,
  probe: (port: number) => Promise<boolean>,
  recheck: (port: number) => Promise<boolean> = probe,
): Promise<AssignedPorts> {
  const commonDir = ctx.repo.commonDir;
  const engine = enginePorts(ctx, target.project);
  const blocked = new Set<number>(engine.others);
  // Ports this stack's own containers publish are its own: never "taken".
  const free = new Set<number>(engine.own);
  const before = portSources(ctx, target.project).recorded ?? {};
  const held = new Set(Object.values(before));
  // Without a container listing (an engine whose `ps` output wtc cannot read)
  // a running stack's ports cannot be told from someone else's: the ports it
  // recorded are taken to be its own, rather than moved on every start.
  if (ctx.stacks && ctx.stacks.containers() === null && (ctx.stacks.state(target.project)?.running ?? 1) > 0) {
    for (const port of held) free.add(port);
  }
  const persisted = fs.existsSync(stateFile(commonDir));

  for (let round = 0; round < 100; round++) {
    const settle = (): number[] | Record<string, number> => {
      const state = persisted ? peekState(commonDir) : null;
      if (state) refreshRecordedPorts(ctx, state);
      const view = stackView(ctx, target.dir);
      const remap = stackRemap(ctx, target.dir, target.project, view);
      // Every record the registry holds right now counts, also of a worktree
      // another process registered after this context was built.
      const sources = state ? registrySources(state, target.project) : undefined;
      const { allocations } = stackAllocations(ctx, target, remap.targets, { view, blocked, sources });
      const unknown = allocations.map((a) => a.port).filter((p) => !free.has(p));
      if (unknown.length > 0) return unknown;
      const ports = portsByLabel(allocations);
      const record = state?.worktrees.find((r) => r.project === target.project);
      if (state && record && JSON.stringify(record.ports ?? {}) !== JSON.stringify(ports)) {
        record.ports = ports;
        writeState(commonDir, state);
      }
      for (const r of [...ctx.worktrees, ...ctx.orphans, ...ctx.unavailable]) {
        if (r.project === target.project) r.ports = ports;
      }
      return ports;
    };
    const outcome = persisted ? withStateLock(commonDir, settle) : settle();
    if (!Array.isArray(outcome)) {
      const moved = Object.entries(outcome).flatMap(([label, to]) => {
        const from = before[label];
        return from !== undefined && from !== to ? [{ label, from, to }] : [];
      });
      return { blocked, moved };
    }
    for (const port of new Set(outcome)) {
      let busy = await probe(port);
      // A port the stack held a moment ago may still be on its way out (a
      // restart probes right after `compose stop`): moving it would change the
      // stack's URLs for nothing, so it gets a little time before that.
      for (let attempt = 0; busy && held.has(port) && attempt < HELD_PORT_RECHECKS; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, HELD_PORT_RECHECK_MS));
        busy = await recheck(port);
      }
      if (busy) blocked.add(port);
      else free.add(port);
    }
  }
  throw new Error(`Could not find free host ports for ${target.project}: too many are taken.`);
}

/** A stack's port sources straight from the registry. */
function registrySources(state: StateFile, project: string): PortSources {
  const others = new Set<number>();
  let recorded: Record<string, number> | undefined;
  for (const r of state.worktrees) {
    if (r.project === project) recorded = r.ports;
    else for (const p of Object.values(r.ports ?? {})) others.add(p);
  }
  return { recorded, others };
}

/** Bring the context's copy of every record's ports up to date with the registry. */
function refreshRecordedPorts(ctx: WtcContext, state: StateFile): void {
  const byProject = new Map(state.worktrees.map((r) => [r.project, r.ports]));
  for (const r of [...ctx.worktrees, ...ctx.orphans, ...ctx.unavailable]) {
    if (byProject.has(r.project)) r.ports = byProject.get(r.project);
  }
}

/**
 * Ports and compose files for one stack: the `COMPOSE_FILE` list compose
 * would otherwise pick by itself — the compose file, the directory's own
 * compose override if any — followed by wtc's override (see
 * compose/override.ts), or null without one.
 *
 * `start` (`write`) writes the override, after syncing the worktree's
 * compose file from main. `stop` and teardown use the override the stack
 * was started with as it is: rewriting it from the current compose file
 * could name services the stack was not started with.
 */
export function prepareStack(
  ctx: WtcContext,
  target: StackTarget,
  opts: {
    write: boolean;
    blocked?: ReadonlySet<number>;
    extra?: OverrideExtras;
    /** Write nothing at all: a stack without an override runs without one (read-only callers). */
    readOnly?: boolean;
  },
): PreparedStack {
  const file = overridePath(ctx.repo.commonDir, target.project);
  const view = stackView(ctx, target.dir);
  const roots = composeFilesIn(ctx, target.dir);
  const filesWith = (override: string): string | null => {
    // Compose loads a compose override next to the file by itself only when one file is given.
    const userOverride = roots.length === 1 ? findUserOverride(path.dirname(roots[0])) : null;
    return composeFileValue([...roots, ...(userOverride ? [userOverride] : []), override]);
  };
  const remap = stackRemap(ctx, target.dir, target.project, view);
  const stack = stackAllocations(ctx, target, remap.targets, { view, blocked: opts.blocked });
  const warnings = [...view.warnings, ...remap.warnings, ...stack.warnings];
  const extra = opts.extra && !extrasAreEmpty(opts.extra) ? opts.extra : undefined;

  if (!opts.write && fs.existsSync(file)) {
    const composeFile = filesWith(file);
    if (composeFile !== null) return { allocations: stack.allocations, composeFile, warnings: [], view };
  }
  const multiFile = roots.length > 1 || ctx.composeIsCustom;
  if ((!stack.targets && !extra) || opts.readOnly) {
    // Several compose files, or one compose would not find by itself: name them for every call.
    return {
      allocations: stack.allocations,
      composeFile: multiFile ? composeFileValue(roots) : null,
      warnings,
      view,
    };
  }

  const composeFile = filesWith(file);
  if (composeFile === null) {
    return {
      allocations: stackAllocations(ctx, target, null, { view, blocked: opts.blocked }).allocations,
      composeFile: null,
      warnings: [
        ...warnings,
        `A path of ${target.project}'s compose files contains the COMPOSE_FILE separator, so wtc does not remap hardcoded ports or container_name for it.`,
      ],
      view,
    };
  }
  // `stop`/teardown of a stack started before wtc remapped (or whose file
  // was deleted) recreate it.
  if (opts.write || !fs.existsSync(file)) {
    writeOverride(
      file,
      renderOverride(
        target.project,
        view.composeFile,
        stack.targets ?? { ports: [], containerNames: [] },
        stack.allocations,
        extra,
      ),
    );
  }
  return { allocations: stack.allocations, composeFile, warnings, view };
}

export interface ComposeCallOptions {
  cwd: string;
  env?: ComposeCallEnv;
  live: boolean;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
}

/** Run `<compose> -p <project> <args…>` without blocking the event loop. */
export function composeRun(
  engine: ComposeEngine,
  project: string,
  args: string[],
  opts: ComposeCallOptions,
): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key];
  }
  return runAsync(composeBin(engine), composeArgs(engine, project, ...args), {
    cwd: opts.cwd,
    env,
    live: opts.live,
    signal: opts.signal,
    onLine: opts.onLine,
  });
}

/** Prefix an error with what was being done, keeping CommandError details. */
export function withContext(prefix: string, err: unknown): Error {
  if (err instanceof CommandError) {
    err.message = `${prefix}: ${err.message}`;
    return err;
  }
  return new Error(`${prefix}: ${err instanceof Error ? err.message : String(err)}`);
}

/**
 * Report a context's general warnings (and, when asked, its isolation
 * warnings plus what runtime remapping does).
 */
export function reportContextWarnings(
  ctx: WtcContext,
  reporter: Reporter,
  opts: { isolation: boolean },
): void {
  for (const w of ctx.warnings) reporter.warn(w);
  if (opts.isolation) {
    for (const w of ctx.isolationWarnings) reporter.warn(w);
    for (const n of ctx.remapNotes) reporter.info(n);
  }
}

/** Throw if the operation was cancelled (checked between worktrees). */
export function throwIfAborted(io: CoreIo): void {
  if (io.signal?.aborted) throw new Error("Cancelled.");
}

export const NO_WORKTREES_HINT =
  "No extra worktrees found. Create one with:\n  git worktree add ../my-branch my-branch";
