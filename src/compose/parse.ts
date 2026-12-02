import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import type { BindMount, ComposeFile, ComposeService, SharedResource } from "./types.js";

/** The `host:container` string wtc reads a `ports:` entry as, or null (no published port). */
export function portEntryString(p: unknown): string | null {
  if (typeof p === "string") return p;
  if (typeof p === "number") return String(p);
  if (typeof p === "object" && p !== null) {
    const obj = p as Record<string, unknown>;
    if (obj.published != null && obj.target != null) {
      return `${obj.published}:${obj.target}`;
    }
  }
  return null;
}

function parseServicePorts(ports: unknown): string[] {
  if (!Array.isArray(ports)) return [];
  return ports.flatMap((p) => {
    const s = portEntryString(p);
    return s === null ? [] : [s];
  });
}

/** Key for deduplicating `ports:` entries across files (same written value). */
function entryKey(entry: unknown): string {
  return JSON.stringify(entry) ?? String(entry);
}

function uniqueEntries(entries: unknown[]): unknown[] {
  const seen = new Set<string>();
  return entries.filter((e) => {
    const key = entryKey(e);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parseServiceBuild(
  build: unknown,
): ComposeService["build"] | undefined {
  if (typeof build === "string") {
    return { context: build };
  }
  if (typeof build === "object" && build !== null) {
    const obj = build as Record<string, unknown>;
    return {
      context: typeof obj.context === "string" ? obj.context : undefined,
      dockerfile:
        typeof obj.dockerfile === "string" ? obj.dockerfile : undefined,
      ...(typeof obj.dockerfile_inline === "string" ? { inline: true } : {}),
    };
  }
  return undefined;
}

/** `env_file`: a path, or a list of paths and `{ path, required }` entries. */
function parseEnvFile(envFile: unknown): string[] | undefined {
  if (typeof envFile === "string") return [envFile];
  if (Array.isArray(envFile)) {
    return envFile.flatMap((e) => {
      if (typeof e === "string") return [e];
      const p = e && typeof e === "object" ? (e as Record<string, unknown>).path : undefined;
      return typeof p === "string" ? [p] : [];
    });
  }
  return undefined;
}

/** True when every `env_file` entry is a plain path. */
function envFileIsSimple(envFile: unknown): boolean {
  return typeof envFile === "string" || (Array.isArray(envFile) && envFile.every((e) => typeof e === "string"));
}

/** A volume source that names a host path rather than a named volume. */
function isHostPath(source: string): boolean {
  return /^(\.{1,2}($|[\\/])|~($|[\\/])|[\\/]|[A-Za-z]:[\\/])/.test(source);
}

/** A host path of a compose file, absolute: `~` is the home directory, the rest is relative to `baseDir`. */
export function resolveHostPath(source: string, baseDir: string): string {
  if (source === "~" || /^~[\\/]/.test(source)) return path.join(os.homedir(), source.slice(1));
  return path.resolve(baseDir, source);
}

/**
 * A service's volumes, split into bind mounts of host paths and the named
 * volumes it mounts. Sources with `${…}` are left out: their value is only
 * known to compose.
 */
function parseVolumes(
  volumes: unknown,
  baseDir: string,
): { binds: BindMount[]; keys: string[]; targets: Record<string, string> } {
  const binds: BindMount[] = [];
  const keys: string[] = [];
  const targets: Record<string, string> = {};
  if (!Array.isArray(volumes)) return { binds, keys, targets };
  for (const v of volumes) {
    let source: unknown;
    let target: unknown;
    let readOnly = false;
    let type: unknown;
    if (typeof v === "string") {
      // `source:target[:mode]`; a Windows drive letter (`C:\\data`) keeps its colon.
      const parts = v.split(":");
      if (parts.length > 2 && /^[A-Za-z]$/.test(parts[0]) && parts[1].startsWith("\\")) {
        parts.splice(0, 2, `${parts[0]}:${parts[1]}`);
      }
      if (parts.length < 2) continue; // an anonymous volume
      [source, target] = parts;
      readOnly = (parts[2] ?? "").split(",").includes("ro");
    } else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      ({ source, target, type } = o);
      readOnly = o.read_only === true;
    }
    if (typeof source !== "string" || !source || source.includes("$")) continue;
    if (type === "bind" || (type === undefined && isHostPath(source))) {
      binds.push({
        raw: source,
        source: resolveHostPath(source, baseDir),
        ...(typeof target === "string" ? { target } : {}),
        readOnly,
      });
    } else if (type === "volume" || type === undefined) {
      keys.push(source);
      if (typeof target === "string") targets[target] = source;
    }
  }
  return { binds, keys: [...new Set(keys)], targets };
}

/** `depends_on` in its long form: the list form means `condition: service_started`. */
function parseDependsOn(dependsOn: unknown): Record<string, Record<string, unknown>> | undefined {
  if (Array.isArray(dependsOn)) {
    const names = dependsOn.filter((d): d is string => typeof d === "string");
    return names.length > 0
      ? Object.fromEntries(names.map((n) => [n, { condition: "service_started" }]))
      : undefined;
  }
  if (dependsOn && typeof dependsOn === "object") {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [name, def] of Object.entries(dependsOn as Record<string, unknown>)) {
      out[name] = def && typeof def === "object" ? (def as Record<string, unknown>) : { condition: "service_started" };
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

/** `environment` as a map: the list form is `KEY=value` (a bare `KEY` passes the host's value through). */
function parseEnvironment(environment: unknown): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  if (Array.isArray(environment)) {
    for (const e of environment) {
      if (typeof e !== "string") continue;
      const eq = e.indexOf("=");
      if (eq > 0) out[e.slice(0, eq)] = e.slice(eq + 1);
    }
  } else if (environment && typeof environment === "object") {
    for (const [k, v] of Object.entries(environment as Record<string, unknown>)) {
      if (v !== null && v !== undefined) out[k] = String(v);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseHealthcheck(healthcheck: unknown): string | undefined {
  const test = healthcheck && typeof healthcheck === "object" ? (healthcheck as Record<string, unknown>).test : undefined;
  if (typeof test === "string") return test;
  if (Array.isArray(test)) return test.filter((t) => typeof t === "string").join(" ");
  return undefined;
}

/** Networks on which a service pins its address (`ipv4_address`, `ipv6_address`). */
export function parseStaticIps(networks: unknown): string[] {
  if (!networks || typeof networks !== "object" || Array.isArray(networks)) return [];
  return Object.entries(networks as Record<string, unknown>)
    .filter(([, def]) => {
      const d = def && typeof def === "object" ? (def as Record<string, unknown>) : {};
      return d.ipv4_address != null || d.ipv6_address != null;
    })
    .map(([name]) => name);
}

/** Network names a service joins: the keys of the map form, or the list form. */
function parseServiceNetworks(networks: unknown): string[] | undefined {
  if (Array.isArray(networks)) return networks.filter((n): n is string => typeof n === "string");
  if (networks && typeof networks === "object") return Object.keys(networks);
  return undefined;
}

/** `extends: base` or `extends: { service, file }`. */
function parseExtends(ext: unknown): ComposeService["extendsFrom"] {
  if (typeof ext === "string" && ext) return { service: ext };
  if (ext && typeof ext === "object") {
    const o = ext as Record<string, unknown>;
    if (typeof o.service === "string" && o.service) {
      return { service: o.service, ...(typeof o.file === "string" && o.file ? { file: o.file } : {}) };
    }
  }
  return undefined;
}

/**
 * Container names a service joins by name: `network_mode`, `ipc` or `pid`
 * set to `container:<name>`, and `volumes_from: [container:<name>[:ro]]`.
 */
export function parseContainerRefs(s: Record<string, unknown>): string[] {
  const refs: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string" && v.startsWith("container:")) {
      const name = v.slice("container:".length).split(":")[0];
      if (name) refs.push(name);
    }
  };
  add(s.network_mode);
  add(s.ipc);
  add(s.pid);
  if (Array.isArray(s.volumes_from)) s.volumes_from.forEach(add);
  return refs;
}

/** Compose's `!reset` / `!override` tag on a service key, when there is one. */
type KeyTag = (service: string, key: string) => string | undefined;

function parseServicesObject(
  doc: Record<string, unknown>,
  sourcePath: string,
  tagOf: KeyTag = () => undefined,
  baseDir: string = path.dirname(sourcePath),
): ComposeService[] {
  if (!("services" in doc) || !doc.services || typeof doc.services !== "object") {
    return [];
  }

  const servicesObj = doc.services as Record<
    string,
    Record<string, unknown> | null
  >;
  return Object.entries(servicesObj).map(([name, svc]) => {
    // An empty service definition (`foo:` with no body) parses to null.
    const s = svc ?? {};
    const portsTag = tagOf(name, "ports");
    // `!reset` clears the attribute whatever its payload says.
    const portsReset = portsTag === "!reset";
    const nameReset = tagOf(name, "container_name") === "!reset";
    const networksTag = tagOf(name, "networks");
    const networksReset = networksTag === "!reset";
    const networks = networksReset ? undefined : parseServiceNetworks(s.networks);
    const extendsFrom = parseExtends(s.extends);
    const containerRefs = parseContainerRefs(s);
    const staticIps = networksReset ? [] : parseStaticIps(s.networks);
    const volumes = parseVolumes(s.volumes, baseDir);
    const deploy = s.deploy && typeof s.deploy === "object" ? (s.deploy as Record<string, unknown>) : {};
    const noContainer = s.scale === 0 || deploy.replicas === 0 || s.provider != null;
    const dependsOn = parseDependsOn(s.depends_on);
    const environment = parseEnvironment(s.environment);
    const healthcheck = parseHealthcheck(s.healthcheck);
    const profiles = Array.isArray(s.profiles) ? s.profiles.filter((x): x is string => typeof x === "string") : [];
    return {
      name,
      ports: portsReset ? [] : parseServicePorts(s.ports),
      portEntries: portsReset ? [] : Array.isArray(s.ports) ? uniqueEntries(s.ports) : [],
      ...(portsTag === "!override" || portsReset ? { portsReplace: true } : {}),
      ...(s.extends != null ? { extends: true } : {}),
      ...(extendsFrom ? { extendsFrom } : {}),
      ...(containerRefs.length > 0 ? { containerRefs } : {}),
      ...(networks ? { networks } : {}),
      ...(networksTag === "!override" || networksReset ? { networksReplace: true } : {}),
      ...(s.network_mode != null ? { networkMode: true } : {}),
      build: parseServiceBuild(s.build),
      envFile: parseEnvFile(s.env_file),
      ...(envFileIsSimple(s.env_file) ? { envFileSimple: true } : {}),
      ...(noContainer ? { noContainer: true } : {}),
      ...(nameReset ? { containerNameReset: true } : {}),
      ...(!nameReset && typeof s.container_name === "string" && s.container_name
        ? { containerName: s.container_name }
        : {}),
      ...(staticIps.length > 0 ? { staticIps } : {}),
      ...(volumes.binds.length > 0 ? { binds: volumes.binds } : {}),
      ...(volumes.keys.length > 0 ? { volumeKeys: volumes.keys, volumeTargets: volumes.targets } : {}),
      ...(dependsOn ? { dependsOn } : {}),
      ...(environment ? { environment } : {}),
      ...(healthcheck ? { healthcheck } : {}),
      ...(s.network_mode === "host" ? { hostNetwork: true } : {}),
      ...(typeof s.image === "string" && s.image ? { image: s.image } : {}),
      ...(profiles.length > 0 ? { profiles } : {}),
      sourcePath,
    };
  });
}

interface ResourceDef {
  name?: string;
  external: boolean;
  /** A network with `ipam.config` entries: its subnet is pinned. */
  pinned?: boolean;
}

/**
 * Top-level `volumes:` / `networks:` entries. Only `name:` and `external`
 * matter to wtc: either one takes the resource out of the project scope, so
 * every worktree stack would share it.
 */
function parseResources(section: unknown): Map<string, ResourceDef> {
  const out = new Map<string, ResourceDef>();
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    return out;
  }
  for (const [key, raw] of Object.entries(section as Record<string, unknown>)) {
    const def = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    // `external: true`, or the legacy `external: { name: x }` form.
    const external =
      def.external === true ||
      (typeof def.external === "object" && def.external !== null);
    const legacyName =
      typeof def.external === "object" && def.external !== null
        ? (def.external as Record<string, unknown>).name
        : undefined;
    const name =
      typeof def.name === "string" && def.name
        ? def.name
        : typeof legacyName === "string" && legacyName
          ? legacyName
          : undefined;
    const ipam = def.ipam && typeof def.ipam === "object" ? (def.ipam as Record<string, unknown>).config : undefined;
    const pinned = Array.isArray(ipam) && ipam.length > 0;
    out.set(key, { ...(name ? { name } : {}), external, ...(pinned ? { pinned } : {}) });
  }
  return out;
}

/** Host files that top-level `secrets:` / `configs:` entries read (`file:`). */
function parseFileSources(section: unknown, baseDir: string): string[] {
  if (!section || typeof section !== "object" || Array.isArray(section)) return [];
  return Object.values(section as Record<string, unknown>).flatMap((def) => {
    const file = def && typeof def === "object" ? (def as Record<string, unknown>).file : undefined;
    return typeof file === "string" && file && !file.includes("$") ? [resolveHostPath(file, baseDir)] : [];
  });
}

/** Later definitions override earlier ones field by field, like services. */
function mergeResources(
  into: Map<string, ResourceDef>,
  from: Map<string, ResourceDef>,
): void {
  for (const [key, def] of from) {
    const existing = into.get(key);
    into.set(
      key,
      existing
        ? {
            name: def.name ?? existing.name,
            external: def.external || existing.external,
            ...(def.pinned || existing.pinned ? { pinned: true } : {}),
          }
        : def,
    );
  }
}

/**
 * A name built from `${COMPOSE_PROJECT_NAME}` is still per-stack: wtc sets
 * that variable for every worktree (process env and root env file).
 */
export function isProjectScopedName(name: string): boolean {
  return /\$\{?COMPOSE_PROJECT_NAME\b/.test(name);
}

function sharedOnly(defs: Map<string, ResourceDef>): SharedResource[] {
  const out: SharedResource[] = [];
  for (const [key, def] of defs) {
    if (!def.external && (!def.name || isProjectScopedName(def.name))) continue;
    out.push({ key, ...(def.name ? { name: def.name } : {}), external: def.external });
  }
  return out;
}

interface ParseState {
  seen: Set<string>;
  sourceFiles: string[];
  volumes: Map<string, ResourceDef>;
  networks: Map<string, ResourceDef>;
  fileSources: string[];
  /** The top-level `name:` of the files compose is given. */
  name?: string;
}

/**
 * Normalize a top-level `include:` value into a list of resolved absolute
 * paths. Each entry is a string path or a long-form object whose `path` is a
 * string or list of strings. Paths resolve relative to the directory of the
 * file currently being parsed.
 */
function normalizeIncludes(include: unknown, parentPath: string): string[] {
  if (!Array.isArray(include)) return [];

  const dir = path.dirname(parentPath);
  const out: string[] = [];
  for (const entry of include) {
    let paths: string[] = [];
    if (typeof entry === "string") {
      paths = [entry];
    } else if (entry && typeof entry === "object" && "path" in entry) {
      const p = (entry as Record<string, unknown>).path;
      if (typeof p === "string") {
        paths = [p];
      } else if (Array.isArray(p)) {
        paths = p.filter((s): s is string => typeof s === "string");
      }
    }
    for (const p of paths) out.push(path.resolve(dir, p));
  }
  return out;
}

/**
 * Combine two definitions of the same service. Docker Compose deep-merges
 * same-named services across included/overriding files rather than replacing
 * them wholesale, so a later definition that omits `ports` must NOT discard the
 * earlier one's ports — otherwise that service silently loses its per-worktree
 * port isolation. We merge the fields wtc relies on: ports are unioned (deduped
 * by raw mapping so the allocator never sees a duplicate), while build/envFile
 * fall back to the base when the override doesn't set them. sourcePath stays
 * aligned with whichever file actually declared `build`, so getDockerfiles
 * resolves the context relative to the right directory.
 */
function mergeService(
  base: ComposeService,
  override: ComposeService,
): ComposeService {
  // `ports: !override` / `!reset` in the later file replaces the list.
  const ports = override.portsReplace ? [...override.ports] : [...base.ports];
  if (!override.portsReplace) {
    for (const p of override.ports) {
      if (!ports.includes(p)) ports.push(p);
    }
  }
  const sourcePath =
    override.build !== undefined
      ? override.sourcePath
      : base.build !== undefined
        ? base.sourcePath
        : override.sourcePath;
  const containerName = override.containerNameReset
    ? override.containerName
    : (override.containerName ?? base.containerName);
  // `networks: !override` / `!reset` in the later file replaces the service's networks, fixed addresses included.
  const networks = override.networksReplace
    ? [...(override.networks ?? [])]
    : [...new Set([...(base.networks ?? []), ...(override.networks ?? [])])];
  const staticIps = override.networksReplace
    ? [...(override.staticIps ?? [])]
    : [...new Set([...(base.staticIps ?? []), ...(override.staticIps ?? [])])];
  const mounts = mergeMounts(base, override);
  const envFileSimple = (!base.envFile || base.envFileSimple === true) && (!override.envFile || override.envFileSimple === true);
  return {
    name: override.name,
    ports,
    portEntries: override.portsReplace
      ? (override.portEntries ?? [])
      : uniqueEntries([...(base.portEntries ?? []), ...(override.portEntries ?? [])]),
    ...(base.portsReplace || override.portsReplace ? { portsReplace: true } : {}),
    ...(base.extends || override.extends ? { extends: true } : {}),
    ...((override.extendsFrom ?? base.extendsFrom) ? { extendsFrom: override.extendsFrom ?? base.extendsFrom } : {}),
    ...(base.containerRefs || override.containerRefs
      ? { containerRefs: [...new Set([...(base.containerRefs ?? []), ...(override.containerRefs ?? [])])] }
      : {}),
    ...(base.networks || override.networks ? { networks } : {}),
    ...(base.networksReplace || override.networksReplace ? { networksReplace: true } : {}),
    ...(base.networkMode || override.networkMode ? { networkMode: true } : {}),
    build: override.build ?? base.build,
    envFile:
      base.envFile || override.envFile ? [...new Set([...(base.envFile ?? []), ...(override.envFile ?? [])])] : undefined,
    ...((base.envFile || override.envFile) && envFileSimple ? { envFileSimple: true } : {}),
    ...((override.noContainer ?? base.noContainer) ? { noContainer: true } : {}),
    ...(containerName ? { containerName } : {}),
    ...(override.containerNameReset ? { containerNameReset: true } : {}),
    ...(base.staticIps || override.staticIps ? { staticIps } : {}),
    ...(base.binds || override.binds ? { binds: mounts.binds } : {}),
    ...(base.volumeKeys || override.volumeKeys
      ? { volumeKeys: [...new Set(Object.values(mounts.volumeTargets))], volumeTargets: mounts.volumeTargets }
      : {}),
    ...(base.dependsOn || override.dependsOn ? { dependsOn: { ...base.dependsOn, ...override.dependsOn } } : {}),
    ...(base.environment || override.environment
      ? { environment: { ...base.environment, ...override.environment } }
      : {}),
    ...((override.healthcheck ?? base.healthcheck) ? { healthcheck: override.healthcheck ?? base.healthcheck } : {}),
    ...(base.hostNetwork || override.hostNetwork ? { hostNetwork: true } : {}),
    ...((override.image ?? base.image) ? { image: override.image ?? base.image } : {}),
    ...((override.profiles ?? base.profiles) ? { profiles: override.profiles ?? base.profiles } : {}),
    sourcePath,
    ...((sourcePath === override.sourcePath ? override.baseDir : base.baseDir)
      ? { baseDir: sourcePath === override.sourcePath ? override.baseDir : base.baseDir }
      : {}),
  };
}

/**
 * Mounts of both definitions. A later mount at the same mount point
 * replaces the earlier one whatever its kind, as compose merges them: a
 * bind mount there takes a named volume's place, and the other way round.
 */
function mergeMounts(
  base: ComposeService,
  override: ComposeService,
): { binds: BindMount[]; volumeTargets: Record<string, string> } {
  const replaced = new Set<string>([
    ...(override.binds ?? []).flatMap((b) => (b.target ? [b.target] : [])),
    ...Object.keys(override.volumeTargets ?? {}),
  ]);
  return {
    binds: [...(base.binds ?? []).filter((b) => !b.target || !replaced.has(b.target)), ...(override.binds ?? [])],
    volumeTargets: {
      ...Object.fromEntries(Object.entries(base.volumeTargets ?? {}).filter(([target]) => !replaced.has(target))),
      ...override.volumeTargets,
    },
  };
}

/**
 * Fold services in declaration order (included first, in include order, then
 * local), deep-merging any later definition of an already-seen service name
 * onto the earlier one. Replaces a previous wholesale last-writer-wins merge,
 * which silently dropped the base's ports when an override redefined a service
 * without repeating them.
 */
function foldServices(services: ComposeService[]): ComposeService[] {
  const byName = new Map<string, ComposeService>();
  for (const svc of services) {
    const existing = byName.get(svc.name);
    byName.set(svc.name, existing ? mergeService(existing, svc) : svc);
  }
  return [...byName.values()];
}

function parseRecursive(filePath: string, st: ParseState, projectDir?: string, root = false): ComposeService[] {
  if (!fs.existsSync(filePath)) {
    console.warn(`wtc: included compose file not found, skipping: ${filePath}`);
    return [];
  }

  // Key on the realpath so symlinked duplicates and cycles are caught.
  const key = fs.realpathSync.native(filePath);
  if (st.seen.has(key)) return [];
  st.seen.add(key);

  const raw = fs.readFileSync(filePath, "utf-8");
  // Merge keys (`<<: *anchor`) resolved as compose resolves them; compose's
  // own tags (`!reset`, `!override`) kept on the nodes, without warnings.
  const document = parseDocument(raw, { uniqueKeys: false, merge: true });
  if (document.errors.length > 0) {
    throw new Error(`Invalid YAML in ${filePath}: ${document.errors[0].message}`);
  }
  const doc: unknown = document.toJS();
  if (!doc || typeof doc !== "object") return [];
  const tagOf: KeyTag = (service, k) =>
    (document.getIn(["services", service, k], true) as { tag?: string } | undefined)?.tag;

  st.sourceFiles.push(key);

  // Recurse into includes first so local services can override included ones.
  let included: ComposeService[] = [];
  if ("include" in doc) {
    for (const inc of normalizeIncludes(
      (doc as Record<string, unknown>).include,
      filePath,
    )) {
      included = included.concat(parseRecursive(inc, st));
    }
  }

  const record = doc as Record<string, unknown>;
  // The project's own name: a later file given to compose replaces an earlier one's.
  if (root && typeof record.name === "string" && record.name) st.name = record.name;
  mergeResources(st.volumes, parseResources(record.volumes));
  mergeResources(st.networks, parseResources(record.networks));
  // A second `-f` file resolves its relative paths against the project directory, not its own.
  const baseDir = projectDir ?? path.dirname(key);
  st.fileSources.push(...parseFileSources(record.secrets, baseDir), ...parseFileSources(record.configs, baseDir));

  const local = parseServicesObject(record, key, tagOf, baseDir).map((svc) =>
    projectDir && projectDir !== path.dirname(key) ? { ...svc, baseDir: projectDir } : svc,
  );
  return foldServices([...included, ...local]);
}

export function parseComposeFile(composePath: string): ComposeFile {
  return parseComposeFiles([composePath]);
}

/**
 * Parse the compose files compose is given, in order (`-f a -f b`): each
 * later file's services and resources are merged onto the earlier ones, as
 * compose merges them, and relative paths in every file resolve against the
 * first file's directory. One file is the common case.
 */
export function parseComposeFiles(composePaths: string[]): ComposeFile {
  const [first, ...rest] = composePaths.map((p) => path.resolve(p));
  const abs = first;
  const st: ParseState = {
    seen: new Set<string>(),
    sourceFiles: [],
    volumes: new Map(),
    networks: new Map(),
    fileSources: [],
  };
  let services = parseRecursive(abs, st, undefined, true);
  const rootFiles = [st.sourceFiles[0] ?? abs];
  for (const file of rest) {
    const before = st.sourceFiles.length;
    services = foldServices([...services, ...parseRecursive(file, st, path.dirname(abs), true)]);
    if (st.sourceFiles.length > before) rootFiles.push(st.sourceFiles[before]);
  }
  const sharedVolumes = sharedOnly(st.volumes);
  const sharedNetworks = sharedOnly(st.networks);
  const sharedNetworkKeys = new Set(sharedNetworks.map((n) => n.key));
  const sharedVolumeKeys = new Set(sharedVolumes.map((v) => v.key));
  const pinnedNetworks = [...st.networks]
    .filter(([key, def]) => def.pinned && !sharedNetworkKeys.has(key))
    .map(([key]) => key);
  const projectVolumes = [...st.volumes.keys()].filter((key) => !sharedVolumeKeys.has(key));
  const fileSources = [...new Set(st.fileSources)];
  return {
    services,
    composePath: abs,
    sourceFiles: st.sourceFiles,
    sharedVolumes,
    sharedNetworks,
    ...(rootFiles.length > 1 ? { rootFiles } : {}),
    ...(pinnedNetworks.length > 0 ? { pinnedNetworks } : {}),
    ...(projectVolumes.length > 0 ? { projectVolumes } : {}),
    ...(st.name && !st.name.includes("$") ? { projectName: st.name } : {}),
    ...(fileSources.length > 0 ? { fileSources } : {}),
  };
}
