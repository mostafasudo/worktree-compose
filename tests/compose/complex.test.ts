import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseComposeFile, parseComposeFiles } from "../../src/compose/parse.js";
import { resolveComposeRoots } from "../../src/compose/detect.js";
import { remapCandidates, renderOverride } from "../../src/compose/override.js";
import { remapNotes } from "../../src/compose/isolation.js";
import { extractPortMappings } from "../../src/ports/extract.js";
import { resolveWorktreePorts } from "../../src/ports/allocate.js";
import { neededUntrackedFiles, stackHostPaths } from "../../src/sync/files.js";
import { portScheme, worktreeLabel } from "../../src/core/list.js";
import { commitAll, makeRepo, write } from "../helpers/git.js";

describe("what wtc reads from a compose file besides ports", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wtc-complex-")));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const compose = (text: string, name = "compose.yaml") => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };

  it("tells bind mounts of host paths from named and anonymous volumes", () => {
    const file = parseComposeFile(
      compose(
        [
          "services:",
          "  web:",
          "    image: x",
          "    volumes:",
          "      - .:/app",
          "      - ./certs:/certs:ro",
          "      - ~/.config/tool:/root/.config/tool",
          "      - /var/run/docker.sock:/var/run/docker.sock",
          "      - gems:/usr/local/bundle",
          "      - /anonymous",
          "      - ${DATA_DIR}:/data",
          "      - type: bind",
          "        source: ./conf/app.yml",
          "        target: /etc/app.yml",
          "        read_only: true",
          "      - type: volume",
          "        source: cache",
          "        target: /cache",
          "volumes:",
          "  gems:",
          "  cache:",
        ].join("\n"),
      ),
    );
    const web = file.services[0];
    expect(web.binds).toEqual([
      { raw: ".", source: dir, target: "/app", readOnly: false },
      { raw: "./certs", source: path.join(dir, "certs"), target: "/certs", readOnly: true },
      { raw: "~/.config/tool", source: path.join(os.homedir(), ".config/tool"), target: "/root/.config/tool", readOnly: false },
      { raw: "/var/run/docker.sock", source: "/var/run/docker.sock", target: "/var/run/docker.sock", readOnly: false },
      { raw: "./conf/app.yml", source: path.join(dir, "conf/app.yml"), target: "/etc/app.yml", readOnly: true },
    ]);
    expect(web.volumeKeys).toEqual(["gems", "cache"]);
    expect(file.projectVolumes).toEqual(["gems", "cache"]);
  });

  it("reads depends_on, env_file, environment, healthcheck, profiles and static addresses in every form", () => {
    const file = parseComposeFile(
      compose(
        [
          "services:",
          "  api:",
          "    image: x",
          "    profiles: [debug]",
          "    depends_on:",
          "      db:",
          "        condition: service_healthy",
          "        restart: true",
          "      cache:",
          "    env_file:",
          "      - .env.app",
          "      - path: ./local.env",
          "        required: false",
          "    environment:",
          "      - PUBLIC_URL=http://localhost:3000",
          "      - PASSED_THROUGH",
          "    healthcheck:",
          '      test: ["CMD", "curl", "-kf", "https://localhost:3000/healthz"]',
          "    networks:",
          "      backend:",
          "        ipv4_address: 172.28.0.10",
          "  worker:",
          "    image: x",
          "    depends_on: [api]",
          "    environment:",
          "      RETRIES: 3",
          "    network_mode: host",
          "  db:",
          "    image: x",
          "  cache:",
          "    image: x",
          "networks:",
          "  backend:",
          "    ipam:",
          "      config:",
          "        - subnet: 172.28.0.0/16",
          "  shared:",
          "    name: company-net",
          "    ipam:",
          "      config:",
          "        - subnet: 10.9.0.0/16",
          "secrets:",
          "  token:",
          "    file: ./secrets/token.txt",
          "configs:",
          "  nginx:",
          "    file: ./nginx/site.conf",
        ].join("\n"),
      ),
    );
    const [api, worker] = file.services;
    expect(api.dependsOn).toEqual({
      db: { condition: "service_healthy", restart: true },
      cache: { condition: "service_started" },
    });
    expect(api.envFile).toEqual([".env.app", "./local.env"]);
    expect(api.environment).toEqual({ PUBLIC_URL: "http://localhost:3000" });
    expect(api.healthcheck).toBe("CMD curl -kf https://localhost:3000/healthz");
    expect(api.profiles).toEqual(["debug"]);
    expect(api.staticIps).toEqual(["backend"]);
    expect(worker.dependsOn).toEqual({ api: { condition: "service_started" } });
    expect(worker.environment).toEqual({ RETRIES: "3" });
    expect(worker.hostNetwork).toBe(true);
    // A network with a fixed name is shared anyway: only the project's own pinned subnets count.
    expect(file.pinnedNetworks).toEqual(["backend"]);
    expect(file.fileSources).toEqual([path.join(dir, "secrets/token.txt"), path.join(dir, "nginx/site.conf")]);
    expect(portScheme(api, 3000)).toBe("https");
    expect(portScheme(api, 3001)).toBe("http");
    expect(portScheme(undefined, 8443)).toBe("https");
  });

  it("merges several compose files in order, resolving every path against the first one's directory", () => {
    const base = compose(
      'services:\n  web:\n    image: x\n    ports:\n      - "8080:80"\n    volumes:\n      - ./a:/a\n  db:\n    image: pg\nvolumes:\n  data:\n',
      "docker/compose.yml",
    );
    const extra = compose(
      'services:\n  web:\n    ports:\n      - "8443:443"\n    volumes:\n      - ./b:/b\n  admin:\n    image: y\n    build:\n      context: ./admin\n',
      "overrides/extra.yml",
    );

    const file = parseComposeFiles([base, extra]);

    expect(file.composePath).toBe(base);
    expect(file.rootFiles).toEqual([base, extra]);
    expect(file.sourceFiles).toEqual([base, extra]);
    const web = file.services.find((s) => s.name === "web")!;
    expect(web.ports).toEqual(["8080:80", "8443:443"]);
    expect(web.binds!.map((b) => b.source)).toEqual([path.join(dir, "docker/a"), path.join(dir, "docker/b")]);
    expect(file.services.find((s) => s.name === "admin")!.baseDir).toBe(path.join(dir, "docker"));
    // Ports of a second file are the project's own, not an included file's: they can be remapped.
    expect(remapCandidates(file, extractPortMappings(file.services)).targets.ports.map((m) => m.raw)).toEqual([
      "8080:80",
      "8443:443",
    ]);
  });

  it("merges a later file as compose does: replaced networks and mount points, added env files, the last name", () => {
    const base = compose(
      [
        "name: store",
        "services:",
        "  web:",
        "    image: x",
        "    env_file: [base.env]",
        "    networks:",
        "      backend:",
        "        ipv4_address: 10.5.0.10",
        "    volumes:",
        "      - cache:/app/cache",
        "      - ./conf:/app/conf",
        "      - data:/data",
        "  job:",
        "    image: x",
        "    scale: 0",
        "  batch:",
        "    image: x",
        "    deploy:",
        "      replicas: 0",
        "volumes:",
        "  cache:",
        "  conf:",
        "  data:",
        "networks:",
        "  backend:",
        "  front:",
        "",
      ].join("\n"),
      "compose.yml",
    );
    const dev = compose(
      [
        "services:",
        "  web:",
        "    env_file:",
        "      - path: dev.env",
        "        required: false",
        "    networks: !override",
        "      - front",
        "    volumes:",
        "      - ./cache:/app/cache",
        "      - conf:/app/conf",
        "",
      ].join("\n"),
      "dev.yml",
    );

    const one = parseComposeFile(base);
    const merged = parseComposeFiles([base, dev]);

    const web = merged.services.find((s) => s.name === "web")!;
    // `networks: !override` drops the earlier network, and the fixed address with it.
    expect(one.services.find((s) => s.name === "web")).toMatchObject({ networks: ["backend"], staticIps: ["backend"] });
    expect(web).toMatchObject({ networks: ["front"], staticIps: [] });
    // A bind mount takes the named volume's mount point, and the other way round.
    expect(web.binds!.map((b) => b.target)).toEqual(["/app/cache"]);
    expect(web.volumeKeys!.sort()).toEqual(["conf", "data"]);
    // Env files add up; a `{ path, required }` entry makes the list one wtc cannot write out again exactly.
    expect(web.envFile).toEqual(["base.env", "dev.env"]);
    expect(one.services.find((s) => s.name === "web")!.envFileSimple).toBe(true);
    expect(web.envFileSimple).toBeUndefined();
    // Services that never have a container.
    expect(merged.services.filter((s) => s.noContainer).map((s) => s.name)).toEqual(["job", "batch"]);
    expect(merged.projectName).toBe("store");
    expect(parseComposeFile(compose("name: ${STACK}-x\nservices: {}\n", "vars.yml")).projectName).toBeUndefined();
  });

  it("drops pinned subnets and static addresses in the override, with the other remaps", () => {
    const file = parseComposeFile(
      compose(
        [
          "services:",
          "  web:",
          "    image: x",
          "    container_name: web",
          "    ports:",
          '      - "8080:80"',
          "    networks:",
          "      backend:",
          "        ipv4_address: 172.28.0.10",
          "networks:",
          "  backend:",
          "    ipam:",
          "      config:",
          "        - subnet: 172.28.0.0/16",
        ].join("\n"),
      ),
    );
    const mappings = extractPortMappings(file.services);
    const { targets } = remapCandidates(file, mappings);
    expect(targets.networks).toEqual(["backend"]);
    expect(targets.staticIps).toEqual([{ service: "web", network: "backend" }]);

    const yaml = renderOverride("app-wt-1-x", file, targets, resolveWorktreePorts(mappings, 1, 1, targets.ports));

    expect(yaml).toContain(
      [
        "services:",
        "  web:",
        "    ports: !override",
        '      - "28081:80"',
        "    container_name: !reset null",
        "    networks:",
        "      backend:",
        "        aliases:",
        '          - "web"',
        "        ipv4_address: !reset null",
        "        ipv6_address: !reset null",
        "networks:",
        "  backend:",
        "    ipam: !reset null",
      ].join("\n"),
    );
    expect(remapNotes(targets, mappings)).toContain(
      'Dropping fixed subnets per worktree at runtime (the engine picks a free one for each stack): network "backend".',
    );
  });

  it("carries shared services, rewritten depends_on and extra env files in the override", () => {
    const file = parseComposeFile(
      compose("services:\n  api:\n    image: x\n    depends_on: [search, db]\n  search:\n    image: es\n  db:\n    image: pg\n"),
    );
    const yaml = renderOverride("p", file, { ports: [], containerNames: [] }, [], {
      shared: ["search"],
      dependsOn: { api: { db: { condition: "service_started" } } },
      envFiles: { api: ["/wt/.env.local"] },
    });
    expect(yaml).toContain(
      [
        "services:",
        "  api:",
        "    depends_on: !override",
        "      db:",
        '        condition: "service_started"',
        "    env_file:",
        '      - "/wt/.env.local"',
        "  search:",
        "    profiles: !override",
        '      - "wtc-shared"',
      ].join("\n"),
    );
  });

  it("replaces a shared service's own profiles, and a whole env_file list where the order matters", () => {
    const file = parseComposeFile(
      compose("services:\n  api:\n    image: x\n    env_file: [base.env, local.env]\n  search:\n    image: es\n    profiles: [search]\n"),
    );
    const yaml = renderOverride("p", file, { ports: [], containerNames: [] }, [], {
      shared: ["search"],
      envFileLists: { api: ["/wt/base.env", "/wt/base.env.local", "/wt/local.env"] },
    });
    expect(yaml).toContain(
      [
        "  api:",
        "    env_file: !override",
        '      - "/wt/base.env"',
        '      - "/wt/base.env.local"',
        '      - "/wt/local.env"',
        "  search:",
        "    profiles: !override",
        '      - "wtc-shared"',
      ].join("\n"),
    );
  });

  it("gives a hardcoded compose port its own port, even when a host process's port has the same default", () => {
    const file = parseComposeFile(compose('services:\n  web:\n    image: x\n    ports:\n      - "3000:80"\n'));
    const web = extractPortMappings(file.services);
    const host = { serviceName: "(host)", envVar: "PORT", defaultPort: 3000, containerPort: 3000, raw: "" };
    const allocations = resolveWorktreePorts([...web, host], 1, 1, web);

    expect(allocations.map((a) => [a.serviceName, a.port])).toEqual([
      ["(host)", 23001],
      ["web", 23002],
    ]);
    const yaml = renderOverride("p", file, { ports: web, containerNames: [] }, allocations);
    expect(yaml).toContain('- "23002:80"');
  });

  it("cuts a long list of remapped ports in the start note, and keeps it whole for doctor", () => {
    const lines = ["services:"];
    for (let i = 0; i < 9; i++) lines.push(`  s${i}:`, "    image: x", "    ports:", `      - "${7000 + i}:80"`);
    const file = parseComposeFile(compose(lines.join("\n")));
    const mappings = extractPortMappings(file.services);
    const { targets } = remapCandidates(file, mappings);

    expect(remapNotes(targets, mappings)[0]).toBe(
      "Remapping hardcoded host ports per worktree at runtime (your compose file is unchanged): " +
        "s0 7000:80, s1 7001:80, s2 7002:80, s3 7003:80, s4 7004:80, s5 7005:80 and 3 more ('wtc doctor' lists them all). " +
        "In env values each goes by a generated name, e.g. ${WTC_S0_PORT}.",
    );
    expect(remapNotes(targets, mappings, true)[0]).toContain("s8 7008:80.");
  });
});

describe("where the compose file is", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wtc-roots-")));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const touch = (rel: string) => write(dir, rel, "services: {}\n");

  it("prefers a default name at the root", () => {
    touch("docker/compose.yml");
    const root = touch("docker-compose.yml");
    expect(resolveComposeRoots(dir)).toEqual({ files: [root], custom: false });
  });

  it("finds the one compose file in a usual subdirectory, and says so", () => {
    const file = touch("docker/compose.yml");
    const roots = resolveComposeRoots(dir);
    expect(roots.files).toEqual([file]);
    expect(roots.custom).toBe(true);
    expect(roots.note).toMatch(/Using docker\/compose\.yml as the compose file/);
  });

  it("does not guess between several", () => {
    touch("docker/compose.yml");
    touch("deploy/docker-compose.yml");
    expect(() => resolveComposeRoots(dir)).toThrow(
      /several elsewhere: docker\/compose\.yml, deploy\/docker-compose\.yml\. Set "composeFile"/,
    );
  });

  it("takes the configured file or files, which must exist inside the repository", () => {
    const a = touch("infra/stack.yml");
    const b = touch("infra/extra.yml");
    expect(resolveComposeRoots(dir, "infra/stack.yml")).toEqual({ files: [a], custom: true });
    expect(resolveComposeRoots(dir, ["infra/stack.yml", "infra/extra.yml"])).toEqual({ files: [a, b], custom: true });
    expect(() => resolveComposeRoots(dir, "../outside.yml")).toThrow(/must be a path inside the repository/);
    expect(() => resolveComposeRoots(dir, "missing.yml")).toThrow(/"composeFile" entry "missing.yml" does not exist/);
    expect(() => resolveComposeRoots(dir, "infra")).toThrow(/"composeFile" entry "infra" is not a file/);
    // The default file, named explicitly, is still the default.
    const root = touch("compose.yaml");
    expect(resolveComposeRoots(dir, "compose.yaml")).toEqual({ files: [root], custom: false });
  });

  it("is empty when there is none", () => {
    expect(resolveComposeRoots(dir)).toEqual({ files: [], custom: false });
  });
});

describe("untracked files a worktree needs", () => {
  it("lists what the stack reads and git does not track, marking a large directory", () => {
    const { base, root } = makeRepo("needs");
    try {
      write(
        root,
        "compose.yaml",
        [
          "services:",
          "  web:",
          "    image: x",
          "    env_file: ./config/local.env",
          "    volumes:",
          "      - .:/app",
          "      - ./certs:/certs",
          "      - ./tracked.conf:/etc/tracked.conf",
          "      - ./data:/data",
          "      - ./assets:/srv/assets",
          "      - ./state/app.sqlite3:/app/app.sqlite3",
          "      - ./pg:/srv/pg",
          "      - ./missing:/missing",
          "      - ~/.tool:/root/.tool",
          "secrets:",
          "  token:",
          "    file: ./secrets/token.txt",
        ].join("\n"),
      );
      write(root, "tracked.conf", "x\n");
      write(root, ".gitignore", "/certs/\n/config/local.env\n/data/\n/assets/\n/state/\n/pg/\n/secrets/\n/extra/\n");
      write(root, ".worktreeinclude", "extra/*.key\n");
      commitAll(root, "project");
      write(root, "certs/dev.pem", "cert\n");
      write(root, "config/local.env", "A=1\n");
      write(root, "secrets/token.txt", "t\n");
      write(root, "extra/a.key", "k\n");
      write(root, "extra/b.txt", "no\n");
      write(root, "data/cache.bin", "x\n");
      write(root, "state/app.sqlite3", "db\n");
      write(root, "pg/PG_VERSION", "16\n");
      for (let i = 0; i < 2001; i++) write(root, `assets/f${i}`, "");
      const file = parseComposeFile(path.join(root, "compose.yaml"));

      expect(stackHostPaths(file, root).sort()).toEqual(
        ["assets", "certs", "config/local.env", "data", "missing", "pg", "secrets/token.txt", "state/app.sqlite3", "tracked.conf"].sort(),
      );
      expect(neededUntrackedFiles(root, file)).toEqual([
        { rel: "certs", reason: "stack" },
        // Mounted where containers keep state, a database file, a database's directory: data, never copied unasked.
        { rel: "data", reason: "stack", data: true },
        { rel: "assets", reason: "stack", tooLarge: true },
        { rel: "state/app.sqlite3", reason: "stack", data: true },
        { rel: "pg", reason: "stack", data: true },
        { rel: "config/local.env", reason: "stack" },
        { rel: "secrets/token.txt", reason: "stack" },
        { rel: "extra/a.key", reason: "include" },
      ]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("how a worktree is named in a table", () => {
  it("is its branch, or its directory when the HEAD is detached", () => {
    expect(worktreeLabel({ branch: "feat-a", detached: false, path: "/w/app-feat-a" })).toBe("feat-a");
    expect(worktreeLabel({ branch: "detached", detached: true, path: "/home/me/.agent/worktrees/2df8/app" })).toBe(
      "detached (2df8/app)",
    );
  });
});
