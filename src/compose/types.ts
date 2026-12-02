export interface ComposeService {
  name: string;
  ports: string[];
  /**
   * Every `ports:` entry as written (string, number, or long-form object),
   * merged across files like `ports`. A runtime override that replaces the
   * list must reproduce the entries it does not remap exactly.
   */
  portEntries?: unknown[];
  /** `ports: !override` / `!reset`: the list replaces earlier files' lists instead of adding to them. */
  portsReplace?: boolean;
  /** The service uses `extends:`, so it may inherit ports wtc cannot see. */
  extends?: boolean;
  /** What `extends:` names: a service, in another file when `file` is set. */
  extendsFrom?: { service: string; file?: string };
  /** Container names the service joins by name (`network_mode: container:<name>`, `volumes_from`, …). */
  containerRefs?: string[];
  /** Networks the service joins (absent: only the project's `default`). */
  networks?: string[];
  /** `networks: !override` / `!reset`: the service's networks replace earlier files' instead of adding to them. */
  networksReplace?: boolean;
  /** The service sets `network_mode` (host, none, another container…): no networks of its own. */
  networkMode?: boolean;
  /** `container_name: !reset` in a later file dropped any earlier name. */
  containerNameReset?: boolean;
  build?: {
    context?: string;
    dockerfile?: string;
    /** `dockerfile_inline` is set: there is no Dockerfile on disk to sync. */
    inline?: boolean;
  };
  envFile?: string[];
  /** Every `env_file` entry is a plain path (none is a `{ path, required, format }` entry). */
  envFileSimple?: boolean;
  /** Fixed `container_name` — breaks running the same stack twice. */
  containerName?: string;
  /** Networks on which the service asks for a fixed `ipv4_address` / `ipv6_address`. */
  staticIps?: string[];
  /** Bind mounts whose source is a host path (absolute, resolved against the declaring file). */
  binds?: BindMount[];
  /** Top-level volume keys the service mounts. */
  volumeKeys?: string[];
  /** The same mounts by mount point (container path to volume key): a later file's mount there replaces it. */
  volumeTargets?: Record<string, string>;
  /** The service never has a container of its own (`scale: 0`, `deploy.replicas: 0`, a `provider:` service). */
  noContainer?: boolean;
  /** `depends_on`, in its long form (service → condition and friends). */
  dependsOn?: Record<string, Record<string, unknown>>;
  /** `environment`, as written (values not interpolated). */
  environment?: Record<string, string>;
  /** The healthcheck's test command, joined into one string. */
  healthcheck?: string;
  /** `network_mode: host`: the service publishes straight on the host, so nothing can be remapped. */
  hostNetwork?: boolean;
  image?: string;
  profiles?: string[];
  /** Absolute path of the compose file that declared this service. */
  sourcePath: string;
  /**
   * Directory the service's relative paths resolve against when it is not
   * the declaring file's own: the project directory, for a service declared
   * in a second `-f` file.
   */
  baseDir?: string;
}

export interface BindMount {
  /** Host path as written (`./certs`, `~/.config/gcloud`, `/var/run/docker.sock`). */
  raw: string;
  /** Absolute host path; `~` is the home directory. */
  source: string;
  /** Mount point in the container. */
  target?: string;
  readOnly: boolean;
}

/**
 * A top-level volume or network that is NOT scoped to the compose project:
 * it sets an explicit `name:` or is `external`. Every worktree stack would
 * share it.
 */
export interface SharedResource {
  /** Key under `volumes:` / `networks:`. */
  key: string;
  /** Explicit `name:` when set. */
  name?: string;
  external: boolean;
}

export interface ComposeFile {
  services: ComposeService[];
  /** Resolved absolute path of the root compose file. */
  composePath: string;
  /** Absolute paths of the root file plus all transitively-included files, root first. */
  sourceFiles: string[];
  /**
   * The files compose is given, in order, when there are several (`-f a -f
   * b`): `composePath` is the first, and its directory is the project
   * directory every relative path resolves against.
   */
  rootFiles?: string[];
  /** Top-level volumes with a fixed name or `external`. */
  sharedVolumes: SharedResource[];
  /** Top-level networks with a fixed name or `external`. */
  sharedNetworks: SharedResource[];
  /**
   * Networks of the project that pin their addresses (`ipam.config`): a
   * second stack cannot create the same subnet.
   */
  pinnedNetworks?: string[];
  /** Top-level volume keys that belong to the project (no fixed name, not external). */
  projectVolumes?: string[];
  /** The top-level `name:` — the project's name where nothing else sets one (absent when it is built from variables). */
  projectName?: string;
  /** Host files that top-level `secrets:` / `configs:` read (`file:`), absolute. */
  fileSources?: string[];
}
