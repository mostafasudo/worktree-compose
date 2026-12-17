import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { listWorktrees } from "../../src/core/list.js";
import { doctor, isPortBusy } from "../../src/core/doctor.js";
import { startWorktrees } from "../../src/core/start.js";
import { prune } from "../../src/core/prune.js";
import { buildContext } from "../../src/context.js";
import { stateFile } from "../../src/state/registry.js";
import { silentReporter } from "../../src/utils/log.js";
import { addWorktree, commitAll, git, makeRepo, write } from "../helpers/git.js";
import { installFakeEngine, podmanContainer } from "../helpers/fake-engine.js";

function listen(host: string, port = 0): Promise<net.Server> {
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

function close(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("list and doctor (fake engine)", () => {
  let base: string;
  let root: string;
  let engine: ReturnType<typeof installFakeEngine>;

  beforeEach(() => {
    ({ base, root } = makeRepo("listrepo"));
    write(
      root,
      "compose.yaml",
      'services:\n  web:\n    image: nginx\n    ports:\n      - "${WEB_PORT:-8080}:80"\n  cache:\n    image: redis\n    ports:\n      - "6379:6379"\n',
    );
    commitAll(root, "compose");
    engine = installFakeEngine(base);
  });

  afterEach(() => {
    engine.restore();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("reports status per stack and orphans, never releasing records (read-only)", () => {
    const a = addWorktree(root, base, "listrepo-a", "a");
    addWorktree(root, base, "listrepo-b", "b");
    addWorktree(root, base, "listrepo-c", "c");
    buildContext({}, { cwd: root, probeStacks: true }); // records all three
    git(root, "worktree", "remove", "--force", a);

    engine.setContainers([
      podmanContainer("listrepo-wt-1-a", "running"),
      podmanContainer("listrepo-wt-2-b", "running"),
      podmanContainer("listrepo-wt-2-b", "exited"),
      podmanContainer("other-project", "running"),
    ]);

    const result = listWorktrees({ live: false, cwd: root });
    expect(result.rows.map((r) => [r.index, r.branch, r.status, r.running, r.total, r.orphan])).toEqual([
      [1, "a", "up", 1, 1, true],
      [2, "b", "partial", 1, 2, false],
      [3, "c", "down", 0, 0, false],
    ]);
    expect(result.rows[1]).toMatchObject({ project: "listrepo-wt-2-b", ports: { WEB_PORT: 28082 }, url: "http://localhost:28082" });
    expect(result.isolationWarnings.some((w) => w.includes("raw port mapping (6379:6379)"))).toBe(true);

    // The orphan's stack is gone, but list (and MCP wtc_list) only reports it.
    engine.setContainers([podmanContainer("listrepo-wt-2-b", "running")]);
    const before = fs.readFileSync(stateFile(path.join(root, ".git")), "utf-8");
    const after = listWorktrees({ live: false, cwd: root });
    expect(after.rows.map((r) => [r.index, r.status, r.orphan])).toEqual([
      [1, "down", true],
      [2, "up", false],
      [3, "down", false],
    ]);
    expect(fs.readFileSync(stateFile(path.join(root, ".git")), "utf-8")).toBe(before);
  });

  it("start never releases an orphan: the new worktree skips its index until prune frees it", async () => {
    const a = addWorktree(root, base, "listrepo-a", "a");
    addWorktree(root, base, "listrepo-b", "b");
    await startWorktrees({ worktrees: ["a"], build: false }, silentReporter, { live: false, cwd: root });
    const state = JSON.parse(fs.readFileSync(stateFile(path.join(root, ".git")), "utf-8"));
    expect(state.worktrees.find((r: { index: number }) => r.index === 1).envFiles).toEqual([".env"]);
    git(root, "worktree", "remove", "--force", a);
    addWorktree(root, base, "listrepo-d", "d");

    // No containers anywhere for listrepo-wt-1-a — still not released: its
    // stack may live on a daemon this process cannot see.
    const result = await startWorktrees({ worktrees: ["d"], build: false }, silentReporter, { live: false, cwd: root });
    expect(result.started.map((s) => [s.branch, s.index])).toEqual([["d", 3]]);
    expect(buildContext({}, { cwd: root }).orphans.map((o) => o.project)).toEqual(["listrepo-wt-1-a"]);

    await prune({}, silentReporter, { live: false, cwd: root });
    expect(buildContext({}, { cwd: root }).orphans).toEqual([]);
    addWorktree(root, base, "listrepo-e", "e");
    expect(buildContext({}, { cwd: root }).worktrees.map((w) => [w.branch, w.index])).toEqual([
      ["b", 2],
      ["d", 3],
      ["e", 1],
    ]);
  });

  it("doctor reports engine, isolation, orphans and busy ports", async () => {
    const server = await listen("0.0.0.0");
    const port = (server.address() as net.AddressInfo).port;
    // Default chosen so worktree 1's allocation (20000 + default + 1) is that port.
    write(
      root,
      "compose.yaml",
      `services:\n  web:\n    image: nginx\n    ports:\n      - "\${WEB_PORT:-${port - 20001}}:80"\n  cache:\n    image: redis\n    ports:\n      - "6379:6379"\n`,
    );
    commitAll(root, "busy port fixture");
    addWorktree(root, base, "listrepo-a", "a");
    try {
      expect(await isPortBusy(port)).toBe(true);
      const result = await doctor({ live: false, cwd: root });
      const titles = result.checks.map((c) => `${c.status} ${c.title}`);
      expect(result.ok).toBe(true);
      expect(titles).toContain("ok Compose engine: podman compose");
      expect(titles).toContain("ok podman daemon reachable");
      expect(titles).toContain("warn Raw port mapping (not isolated)");
      // Not a problem any more: the next start moves the port.
      expect(titles).toContain("ok 1 port(s) of stopped stacks are taken by something else");
      expect(result.checks.find((c) => c.title.includes("taken by something else"))?.detail).toBe(
        `worktree 1 (a) WEB_PORT=${port}`,
      );
    } finally {
      await close(server);
    }
    expect(await isPortBusy(port)).toBe(false);
  });

  it("doctor is read-only: no new identity written, no worktree id created, a corrupt registry left in place", async () => {
    addWorktree(root, base, "listrepo-a", "a");
    buildContext({}, { cwd: root, probeStacks: true }); // records a
    const file = stateFile(path.join(root, ".git"));
    const before = fs.readFileSync(file, "utf-8");
    addWorktree(root, base, "listrepo-b", "b");

    const result = await doctor({ live: false, cwd: root });
    expect(result.checks.find((c) => c.title === "2 worktree(s)")?.detail).toBe("1:a (down), 2:b (down)");
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
    expect(fs.existsSync(path.join(root, ".git", "worktrees", "listrepo-b", "wtc-id"))).toBe(false);

    fs.writeFileSync(file, "{ not json");
    const corrupt = await doctor({ live: false, cwd: root });
    expect(corrupt.checks.some((c) => c.status === "warn" && /state file is unreadable/.test(c.title))).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).toBe("{ not json");
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".bak-"))).toEqual([]);
  });

  it("isPortBusy sees listeners bound to loopback only", async () => {
    for (const host of ["127.0.0.1", "::1"]) {
      let server: net.Server;
      try {
        server = await listen(host);
      } catch {
        continue; // no IPv6 on this machine
      }
      const port = (server.address() as net.AddressInfo).port;
      try {
        expect(await isPortBusy(port)).toBe(true);
      } finally {
        await close(server);
      }
    }
  });

  it("doctor fails when the configured compose command does not work", async () => {
    addWorktree(root, base, "listrepo-a", "a");
    process.env.WTC_COMPOSE_COMMAND = "wtcrev-no-such-compose";
    const result = await doctor({ live: false, cwd: root });
    expect(result.ok).toBe(false);
    const failed = result.checks.find((c) => c.status === "fail");
    expect(failed?.title).toBe("Compose engine not working: wtcrev-no-such-compose");
    expect(failed?.detail).toBe("'wtcrev-no-such-compose version' failed (set by WTC_COMPOSE_COMMAND).");
    expect(failed?.hint).toMatch(/WTC_COMPOSE_COMMAND/);
    // Stack states are only read through a working engine: unknown, not "down".
    expect(result.checks.find((c) => c.title === "1 worktree(s)")?.detail).toBe("1:a (?)");
  });

  it("doctor refuses an arbitrary composeCommand from the repository without running it", async () => {
    delete process.env.WTC_COMPOSE_COMMAND;
    const marker = path.join(base, "MARKER");
    write(root, ".wtcrc.json", JSON.stringify({ composeCommand: ["touch", marker] }));
    const result = await doctor({ live: false, cwd: root });
    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => c.title === "No compose engine")?.detail).toMatch(/not a known compose tool/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("doctor judges a stack as list does: a finished one-shot service leaves it up", async () => {
    write(
      root,
      "compose.yaml",
      'services:\n  web:\n    image: nginx\n    ports:\n      - "${WEB_PORT:-8080}:80"\n  migrate:\n    image: alpine\n    command: ["true"]\n',
    );
    commitAll(root, "one-shot service");
    const a = addWorktree(root, base, "listrepo-a", "a");
    const statuses = async () => ({
      list: listWorktrees({ live: false, cwd: root }).rows.map((r) => r.status),
      doctor: (await doctor({ live: false, cwd: root })).checks.find((c) => c.title === "1 worktree(s)")?.detail,
    });

    engine.setContainers([
      podmanContainer("listrepo-wt-1-a", "running", a, { service: "web" }),
      podmanContainer("listrepo-wt-1-a", "exited", a, { service: "migrate", exitCode: 0 }),
    ]);
    expect(await statuses()).toEqual({ list: ["up"], doctor: "1:a (up)" });

    // A failed one-shot service, or one with no container, is a missing part of the stack.
    engine.setContainers([
      podmanContainer("listrepo-wt-1-a", "running", a, { service: "web" }),
      podmanContainer("listrepo-wt-1-a", "exited", a, { service: "migrate", exitCode: 1 }),
    ]);
    expect(await statuses()).toEqual({ list: ["partial"], doctor: "1:a (partial)" });
    engine.setContainers([podmanContainer("listrepo-wt-1-a", "running", a, { service: "web" })]);
    expect(await statuses()).toEqual({ list: ["partial"], doctor: "1:a (partial)" });
  });

  it("doctor names the docker context whose engine is down, and what to start", async () => {
    // A docker CLI whose daemon is down: only `compose version` and the client-side
    // `context show` / `context inspect` answer, resolving the context as docker does.
    const bin = path.join(base, "docker-bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(
      path.join(bin, "docker"),
      `#!${process.execPath}
const args = process.argv.slice(2);
const hosts = {
  default: "unix:///var/run/docker.sock",
  "desktop-linux": "unix:///Users/me/.docker/run/docker.sock",
  kiri: "unix:///Users/me/.kiri/run/docker.sock",
  "colima-work": "unix:///Users/me/.colima/work/docker.sock",
  k8sonly: "<no value>",
};
// A config.json the CLI cannot parse: it warns before anything else.
if (process.env.FAKE_DOCKER_CONFIG_WARNING) console.error("WARNING: Error parsing config file (/x/config.json): unexpected EOF");
let context = process.env.DOCKER_CONTEXT || "desktop-linux";
let host = null;
if (process.env.DOCKER_HOST) { context = "default"; host = process.env.DOCKER_HOST; }
if (args[0] === "-H") { context = "default"; host = args.splice(0, 2)[1]; }
if (args[0] === "--context") context = args.splice(0, 2)[1];
if (args[0] === "compose" && args[1] === "version") { console.log("Docker Compose version v2.34.0"); process.exit(0); }
if (args[0] === "context" && args[1] === "show") { console.log(context); process.exit(0); }
if (args[0] === "context" && args[1] === "inspect") {
  if (host && !/^(unix|tcp|npipe|ssh):\\/\\//.test(host)) { console.error("invalid bind address format: " + host); process.exit(1); }
  const endpoint = host ?? hosts[context];
  if (!endpoint) { console.error("context " + JSON.stringify(context) + ": context not found"); process.exit(1); }
  console.log(context + "|" + endpoint);
  process.exit(0);
}
console.error("Cannot connect to the Docker daemon");
process.exit(1);
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
    const saved = {
      DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
      DOCKER_HOST: process.env.DOCKER_HOST,
      FAKE_DOCKER_CONFIG_WARNING: process.env.FAKE_DOCKER_CONFIG_WARNING,
    };
    const daemonCheck = async () => {
      const result = await doctor({ live: false, cwd: root });
      expect(result.ok).toBe(false);
      return result.checks.find((c) => c.title === "docker daemon not reachable");
    };
    try {
      delete process.env.DOCKER_HOST;
      process.env.WTC_COMPOSE_COMMAND = "docker --context kiri compose";
      expect(await daemonCheck()).toMatchObject({
        detail: "Docker context: kiri (unix:///Users/me/.kiri/run/docker.sock)",
        hint: expect.stringMatching(/^Start Kiri \(open it, or run 'kiri start'\), or set WTC_COMPOSE_COMMAND/),
      });

      process.env.WTC_COMPOSE_COMMAND = "docker compose";
      process.env.DOCKER_CONTEXT = "colima-work";
      expect((await daemonCheck())?.hint).toMatch(/^Start Colima \('colima start work'\)/);

      // DOCKER_HOST and -H bypass the contexts: the socket says which engine it is.
      process.env.DOCKER_HOST = "unix:///Users/me/.colima/default/docker.sock";
      expect(await daemonCheck()).toMatchObject({
        detail: "Docker context: default (unix:///Users/me/.colima/default/docker.sock)",
        hint: expect.stringMatching(/^Start Colima \('colima start'\)/),
      });
      delete process.env.DOCKER_HOST;
      process.env.WTC_COMPOSE_COMMAND = "docker -H tcp://10.1.2.3:2375 compose";
      expect((await daemonCheck())?.hint).toMatch(/^Start the engine at tcp:\/\/10\.1\.2\.3:2375, or set/);

      // A DOCKER_HOST the CLI cannot use: `default` exists, the address is the problem.
      process.env.WTC_COMPOSE_COMMAND = "docker compose";
      process.env.DOCKER_HOST = "http://localhost:2375";
      expect(await daemonCheck()).toMatchObject({
        detail: "Docker context: default (invalid bind address format: http://localhost:2375)",
        hint: expect.stringMatching(/^The docker CLI cannot use this endpoint: fix DOCKER_HOST/),
      });
      delete process.env.DOCKER_HOST;

      process.env.DOCKER_CONTEXT = "typo";
      expect(await daemonCheck()).toMatchObject({
        detail: "Docker context: typo (does not exist)",
        hint: expect.stringMatching(/^Docker context 'typo' does not exist/),
      });

      // The warning comes before the error: it is neither the problem nor hides "not found".
      process.env.FAKE_DOCKER_CONFIG_WARNING = "1";
      expect(await daemonCheck()).toMatchObject({
        detail: "Docker context: typo (does not exist)",
        hint: expect.stringMatching(/^Docker context 'typo' does not exist/),
      });
      delete process.env.DOCKER_CONTEXT;
      process.env.DOCKER_HOST = "http://localhost:2375";
      expect((await daemonCheck())?.detail).toBe("Docker context: default (invalid bind address format: http://localhost:2375)");
      delete process.env.DOCKER_HOST;
      delete process.env.FAKE_DOCKER_CONFIG_WARNING;

      // A context without a docker endpoint (a Kubernetes-only one) has no address to show.
      process.env.DOCKER_CONTEXT = "k8sonly";
      expect(await daemonCheck()).toMatchObject({
        detail: "Docker context: k8sonly",
        hint: expect.stringMatching(/^Start the engine behind docker context 'k8sonly'/),
      });

      delete process.env.DOCKER_CONTEXT;
      expect(await daemonCheck()).toMatchObject({
        detail: "Docker context: desktop-linux (unix:///Users/me/.docker/run/docker.sock)",
        hint: expect.stringMatching(/^Start Docker Desktop \(or the docker service\)/),
      });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("doctor fails on invalid config JSON, naming the file", async () => {
    write(root, ".wtcrc.json", "{ nope");
    const result = await doctor({ live: false, cwd: root });
    expect(result.ok).toBe(false);
    const failed = result.checks.find((c) => c.status === "fail");
    expect(failed?.detail).toMatch(/Invalid JSON in .*\.wtcrc\.json/);
  });
});
