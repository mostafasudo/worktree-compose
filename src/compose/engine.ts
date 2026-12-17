import path from "node:path";
import { CommandError, ENGINE_PROBE_TIMEOUT_MS, run, runSafe } from "../utils/exec.js";
import type { WtcConfig } from "../config.js";

export interface ComposeEngine {
  /** argv prefix for compose, e.g. ["docker","compose"], ["podman","compose"], ["docker-compose"], ["podman-compose"] */
  compose: string[];
  /** Container CLI flavor used for sweeps/status: "docker" | "podman". */
  cli: "docker" | "podman";
  /**
   * argv prefix for container-CLI calls (`ps`, `info`, sweeps): the binary
   * plus any global flags that preceded `compose` (`docker --context colima
   * compose` → `["docker", "--context", "colima"]`), so status and sweeps
   * talk to the same daemon compose does.
   */
  cliArgv: string[];
  /** Human label, e.g. "docker compose". */
  label: string;
}

/** Returns true when `<argv> version` runs successfully. */
export type EngineProbe = (argv: string[]) => boolean;

/** Returns true when the container daemon behind `cliArgv` answers. */
export type DaemonProbe = (cliArgv: string[]) => boolean;

/** Auto-detection order: Compose v2 plugin first, then Podman, then standalone binaries. */
export const ENGINE_CANDIDATES: string[][] = [
  ["docker", "compose"],
  ["podman", "compose"],
  ["docker-compose"],
  ["podman-compose"],
];

export const NO_ENGINE_MESSAGE =
  `No container compose tool found. Install Docker with Compose v2, or Podman ` +
  `(podman compose / podman-compose), or set WTC_COMPOSE_COMMAND / "composeCommand".`;

const defaultProbe: EngineProbe = (argv) =>
  runSafe(argv[0], [...argv.slice(1), "version"], { timeoutMs: ENGINE_PROBE_TIMEOUT_MS }) !== null;

/**
 * `<cliArgv> info`: talks to the daemon (or podman machine), so it exits
 * non-zero when that is down — unlike `version`, which succeeds client-only.
 */
export function daemonCheckArgs(engine: Pick<ComposeEngine, "cliArgv">): [string, string[]] {
  return cliCall(engine, "info");
}

const defaultDaemonProbe: DaemonProbe = (cliArgv) => {
  const [file, args] = daemonCheckArgs({ cliArgv });
  return runSafe(file, args, { timeoutMs: ENGINE_PROBE_TIMEOUT_MS }) !== null;
};

let detected: ComposeEngine | null = null;

export function engineFromArgv(argv: string[]): ComposeEngine {
  const cli = path.basename(argv[0]).includes("podman") ? "podman" : "docker";
  // `<bin> [global flags…] compose`: everything before the `compose`
  // subcommand also applies to plain container-CLI calls.
  const sub = argv.indexOf("compose", 1);
  const cliArgv = sub > 0 ? argv.slice(0, sub) : [cli];
  return { compose: argv, cli, cliArgv, label: argv.join(" ") };
}

function splitCommand(value: string): string[] {
  return value.trim().split(/\s+/).filter(Boolean);
}

function fromConfig(value: unknown, source: string): string[] {
  const argv =
    typeof value === "string"
      ? splitCommand(value)
      : Array.isArray(value) && value.every((v) => typeof v === "string")
        ? (value as string[]).filter((v) => v.trim() !== "")
        : null;
  if (!argv || argv.length === 0) {
    throw new Error(
      `Invalid ${source}: expected a command such as "docker compose" or ["podman", "compose"].`,
    );
  }
  return argv;
}

/** True when `argv` is exactly one of the known compose commands. */
export function isKnownComposeCommand(argv: string[]): boolean {
  return ENGINE_CANDIDATES.some(
    (c) => c.length === argv.length && c.every((part, i) => part === argv[i]),
  );
}

/**
 * Pick the compose command: `WTC_COMPOSE_COMMAND`, then config
 * `composeCommand`, then auto-detection (cached per process). Resolved
 * lazily — only commands that touch containers need it, so `promote` works
 * without Docker installed.
 *
 * `composeCommand` comes from a file committed to the repository, so it may
 * only *choose* one of the known compose tools: an arbitrary argv there
 * would let a cloned repo run any program — even from `wtc doctor` /
 * `wtc_doctor`, which agents treat as read-only — and extra flags such as
 * `docker --config ./dir compose` load repo-shipped CLI plugins. Custom
 * commands belong in `WTC_COMPOSE_COMMAND`, which the user controls.
 *
 * Auto-detection finds the installed candidates (`version` succeeds,
 * which needs no daemon). When more than one is installed it prefers the
 * first whose daemon answers (`info`), so a quit Docker Desktop does not
 * shadow a running Podman; when none answers — or only one is installed —
 * it takes the first installed one.
 */
export function resolveEngine(
  config: WtcConfig,
  env: NodeJS.ProcessEnv = process.env,
  probe?: EngineProbe,
  daemonProbe?: DaemonProbe,
): ComposeEngine {
  const fromEnv = env.WTC_COMPOSE_COMMAND;
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return engineFromArgv(fromConfig(fromEnv, "WTC_COMPOSE_COMMAND"));
  }
  if (config.composeCommand !== undefined) {
    const argv = fromConfig(config.composeCommand, `"composeCommand" config`);
    if (!isKnownComposeCommand(argv)) {
      throw new Error(
        `"composeCommand" ${JSON.stringify(argv.join(" "))} is not a known compose tool ` +
          `(${ENGINE_CANDIDATES.map((c) => c.join(" ")).join(", ")}). ` +
          `Repository config may only choose one of those; to run a custom command, ` +
          `set WTC_COMPOSE_COMMAND in your environment.`,
      );
    }
    return engineFromArgv(argv);
  }

  const injected = probe !== undefined || daemonProbe !== undefined;
  if (!injected && detected) return detected;
  const check = probe ?? defaultProbe;
  // An injected version probe without a daemon probe means "daemons are up".
  const daemonProbeFn = daemonProbe ?? (probe ? () => true : defaultDaemonProbe);

  const installed = ENGINE_CANDIDATES.filter((candidate) => check(candidate)).map(engineFromArgv);
  if (installed.length === 0) throw new Error(NO_ENGINE_MESSAGE);
  let chosen = installed[0];
  if (installed.length > 1) {
    // `docker compose` and `docker-compose` share a daemon: ask it once.
    const answers = new Map<string, boolean>();
    const daemonUp = (engine: ComposeEngine) => {
      const key = engine.cliArgv.join("\0");
      if (!answers.has(key)) answers.set(key, daemonProbeFn(engine.cliArgv));
      return answers.get(key) === true;
    };
    chosen = installed.find(daemonUp) ?? installed[0];
  }
  if (!injected) detected = chosen;
  return chosen;
}

/** Forget the cached auto-detected engine (tests). */
export function resetEngineCache(): void {
  detected = null;
}

/** Arguments (after `engine.compose[0]`) for a compose call on `project`. */
export function composeArgs(
  engine: ComposeEngine,
  project: string,
  ...rest: string[]
): string[] {
  return [...engine.compose.slice(1), "-p", project, ...rest];
}

/** The executable for compose calls. */
export function composeBin(engine: ComposeEngine): string {
  return engine.compose[0];
}

/** `[file, args]` for a container-CLI call (`ps`, `volume ls`, …) on the engine's daemon. */
export function cliCall(engine: Pick<ComposeEngine, "cliArgv">, ...args: string[]): [string, string[]] {
  return [engine.cliArgv[0], [...engine.cliArgv.slice(1), ...args]];
}

/** Where an engine's docker CLI sends its calls. */
export interface DockerEndpoint {
  /** The docker context: the one `--context` or `DOCKER_CONTEXT` names, else the current one (`default` under `-H` / `DOCKER_HOST`). */
  context: string;
  /** The daemon's address (`unix:///…/docker.sock`, `npipe:…`, `tcp://…`); null when it cannot be told. */
  host: string | null;
  /** The context is named but does not exist. */
  missing: boolean;
  /** Why the CLI cannot use the endpoint at all (a malformed DOCKER_HOST, missing TLS files): the first line of its error. */
  problem?: string;
}

const firstLine = (text: string | null | undefined): string => text?.trim().split("\n")[0]?.trim() ?? "";
/** The CLI prints warnings (a config.json it cannot parse) before its fatal error. */
const lastLine = (text: string): string => text.trim().split("\n").at(-1)?.trim() ?? "";

/**
 * The context and daemon address the engine's docker CLI uses, as
 * `<cliArgv> context inspect` resolves them: it follows `--context`, `-H`,
 * `DOCKER_CONTEXT` and `DOCKER_HOST` as every other call does. Null for
 * Podman, or when the CLI cannot tell. Client-only, so it answers while the
 * daemon is down; only asked when it does not answer.
 */
export function dockerEndpoint(engine: Pick<ComposeEngine, "cli" | "cliArgv">): DockerEndpoint | null {
  if (engine.cli !== "docker") return null;
  const opts = { timeoutMs: ENGINE_PROBE_TIMEOUT_MS };
  let stderr = "";
  try {
    const [file, args] = cliCall(engine, "context", "inspect", "--format", "{{.Name}}|{{.Endpoints.docker.Host}}");
    const inspected = firstLine(run(file, args, opts));
    const bar = inspected.indexOf("|");
    const context = bar < 0 ? inspected : inspected.slice(0, bar);
    const host = bar < 0 ? "" : inspected.slice(bar + 1);
    if (context) return { context, host: host && host !== "<no value>" ? host : null, missing: false };
  } catch (err) {
    if (err instanceof CommandError) stderr = err.stderr;
  }
  // `inspect` fails both for a context that does not exist and for an endpoint
  // the CLI cannot set up (a malformed DOCKER_HOST, missing TLS files);
  // `context show` still names the context.
  const [file, args] = cliCall(engine, "context", "show");
  const context = firstLine(runSafe(file, args, opts));
  if (!context) return null;
  if (context !== "default" && /context not found/i.test(stderr)) return { context, host: null, missing: true };
  const problem = lastLine(stderr);
  return { context, host: null, missing: false, ...(problem ? { problem } : {}) };
}

/** The platform's own daemon address: Docker Desktop's or the docker service's. */
const PLATFORM_HOSTS = new Set(["unix:///var/run/docker.sock", "npipe:////./pipe/docker_engine"]);

const DESKTOP = "Start Docker Desktop (or the docker service)";
const KIRI = "Start Kiri (open it, or run 'kiri start')";
// On Linux Kiri runs as a root service that the user needs the kiri group for (host-access starts and enables
// it, and grants that), and in WSL it serves from Windows: 'kiri start' only checks there.
const KIRI_LINUX = "Start Kiri (open it, or run 'sudo kiri host-access $USER')";
const KIRI_WSL = "Start Kiri on Windows (open it, or run 'kiri start' there)";
const colima = (profile: string | undefined): string =>
  `Start Colima ('colima start${profile && profile !== "default" ? ` ${profile}` : ""}')`;

/** The engine a daemon socket belongs to, and how to start it. */
function engineAt(host: string): string | null {
  // Windows pipes may be written with backslashes: npipe://\\.\pipe\docker_engine.
  host = host.replace(/\\/g, "/");
  if (/\/\.docker\/(run|desktop)\/docker\.sock$/.test(host) || /^npipe:.*\/dockerDesktop(Linux|Windows)Engine$/i.test(host)) {
    return DESKTOP;
  }
  // Kiri: ~/.kiri/run (macOS), /run/kiri (Linux), /mnt/wsl/kiri/sockets/<distro> (WSL), the kiri pipe (Windows).
  if (/\/run\/kiri\/docker\.sock$/.test(host)) return KIRI_LINUX;
  if (/\/kiri\/sockets\/[^/]+\/docker\.sock$/.test(host)) return KIRI_WSL;
  if (/\/\.kiri\/run\/docker\.sock$/.test(host) || /^npipe:.*\/pipe\/kiri$/i.test(host)) return KIRI;
  if (/\/\.orbstack\/run\/docker\.sock$/.test(host)) return "Start OrbStack (open it, or run 'orb start')";
  // Colima keeps its sockets in ~/.colima/<profile>, or ~/.config/colima/<profile> on Linux; ~/.colima/docker.sock
  // is the default profile's, kept from before profiles had folders.
  if (/\/\.?colima\/docker\.sock$/.test(host)) return colima(undefined);
  const profile = /\/\.?colima\/([^/]+)\/docker\.sock$/.exec(host)?.[1];
  if (profile !== undefined) return colima(profile);
  if (/\/\.rd\/docker\.sock$/.test(host)) return "Start Rancher Desktop";
  if (/podman/.test(host)) return "Start Podman ('podman machine start', or its podman.socket service on Linux)";
  return null;
}

/** The engine a docker context is named after, and how to start it; `host` is its local socket, if any. */
function engineNamed(context: string, host: string): string | null {
  if (context === "desktop-linux" || context === "desktop-windows") return DESKTOP;
  if (context === "kiri") return KIRI;
  if (context === "orbstack") return "Start OrbStack (open it, or run 'orb start')";
  const colimaName = /^colima(?:-(.+))?$/.exec(context);
  if (colimaName) {
    // Colima's sockets are <home>/<profile>/docker.sock (COLIMA_HOME moves <home>). A folder that is not the
    // name's profile leaves the profile unknown: no start command that might start the wrong one.
    const folder = /\/([^/]+)\/docker\.sock$/.exec(host)?.[1];
    if (folder && folder !== (colimaName[1] ?? "default")) return "Start the Colima profile behind this socket ('colima list' shows them)";
    return colima(colimaName[1]);
  }
  if (context === "rancher-desktop") return "Start Rancher Desktop";
  return null;
}

/**
 * The engine behind a docker context, and how to start it. The address
 * decides: it is the daemon that did not answer, whatever the context is
 * called (a context named colima-work can point at the default profile's
 * socket). The context's name counts when it has no address, or a local
 * socket no engine is known by (engines can move them: a custom Kiri pipe,
 * COLIMA_HOME). A remote address (tcp://, ssh://) never gets a local
 * engine's start command, from its name or the context's.
 */
function knownEngine(context: string, host: string): string | null {
  if (!host) return engineNamed(context, "");
  // Only a local socket names a local engine: tcp://podman-build:2375 is someone else's daemon.
  if (!/^(unix|npipe):/i.test(host)) return null;
  return engineAt(host) ?? engineNamed(context, host.replace(/\\/g, "/"));
}

/**
 * What to start when the engine's daemon does not answer: Podman's machine;
 * the engine a docker context or socket belongs to (Docker Desktop, Kiri,
 * OrbStack, Colima, Rancher Desktop, Podman); else the context or address by
 * name. A context that does not exist, or an endpoint the CLI cannot use, is
 * said to be so.
 */
export function daemonHint(cli: ComposeEngine["cli"], endpoint: DockerEndpoint | null): string {
  const other = ', or set WTC_COMPOSE_COMMAND to use another engine (e.g. "podman compose").';
  if (cli === "podman") return `Start it with 'podman machine start'${other}`;
  if (endpoint?.missing) {
    return `Docker context '${endpoint.context}' does not exist: pick one 'docker context ls' lists, with 'docker context use', DOCKER_CONTEXT, or --context in WTC_COMPOSE_COMMAND.`;
  }
  if (endpoint?.problem) {
    return (
      `The docker CLI cannot use this endpoint: fix DOCKER_HOST, DOCKER_TLS_VERIFY and DOCKER_CERT_PATH, ` +
      `-H in WTC_COMPOSE_COMMAND, or the context ('docker context inspect ${endpoint.context}').`
    );
  }
  const context = endpoint?.context ?? "default";
  const host = endpoint?.host ?? "";
  const known = knownEngine(context, host);
  if (known) return `${known}${other}`;
  if (context !== "default") return `Start the engine behind docker context '${context}'${other}`;
  if (host && !PLATFORM_HOSTS.has(host.replace(/\\/g, "/").toLowerCase())) return `Start the engine at ${host}${other}`;
  return `Start Docker Desktop (or the docker service)${other}`;
}

/** True for the Compose v2 plugin (`docker compose`, `podman compose`). */
export function isComposePlugin(engine: ComposeEngine): boolean {
  return engine.compose.length >= 2 && engine.compose.includes("compose", 1);
}
