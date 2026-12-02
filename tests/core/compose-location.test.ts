import fs from "node:fs";
import path from "node:path";
import { startWorktrees } from "../../src/core/start.js";
import { stopWorktrees } from "../../src/core/stop.js";
import { downWorktrees } from "../../src/core/down.js";
import { composeSubcommand, resolveStackCall, runCaptured } from "../../src/core/passthrough.js";
import { doctor } from "../../src/core/doctor.js";
import { buildContext, resolveConfig } from "../../src/context.js";
import { selectScope } from "../../src/selectors.js";
import { overridePath } from "../../src/compose/override.js";
import { CollectingReporter, silentReporter } from "../../src/utils/log.js";
import { addWorktree, commitAll, git, makeRepo, write } from "../helpers/git.js";
import { installFakeEngine, recordedCalls, remapHook } from "../helpers/fake-engine.js";

describe("a compose file that is not at the repository root (fake engine)", () => {
  let base: string;
  let root: string;
  let wt: string;
  let engine: ReturnType<typeof installFakeEngine>;
  let savedComposeFile: string | undefined;
  const project = "infra-wt-1-feat";
  const io = (cwd: string) => ({ live: false, cwd, portProbe: async () => false });

  beforeEach(() => {
    savedComposeFile = process.env.COMPOSE_FILE;
    delete process.env.COMPOSE_FILE;
    ({ base, root } = makeRepo("infra"));
    write(root, ".gitignore", ".env\n");
    write(root, "docker/compose.yml", 'services:\n  api:\n    image: node\n    ports:\n      - "${API_PORT:-3000}:3000"\n');
    commitAll(root, "project");
    write(root, "docker/.env", "API_URL=http://localhost:3000\n");
    wt = addWorktree(root, base, "infra-feat", "feat");
    engine = installFakeEngine(base);
    engine.setComposeHook(remapHook(base));
  });

  afterEach(() => {
    engine.restore();
    if (savedComposeFile === undefined) delete process.env.COMPOSE_FILE;
    else process.env.COMPOSE_FILE = savedComposeFile;
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("finds the file by itself, names it on every call, and fills the .env next to it", async () => {
    const reporter = new CollectingReporter();

    await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root));
    await stopWorktrees({ worktrees: ["feat"] }, silentReporter, io(root));

    expect(reporter.lines.join("\n")).toMatch(/Using docker\/compose\.yml as the compose file/);
    const file = path.join(wt, "docker/compose.yml");
    expect(recordedCalls(base).map((c) => [c.args, c.composeFile])).toEqual([
      [`-p ${project} up -d`, file],
      [`-p ${project} stop`, file],
    ]);
    // Compose reads interpolation values from the .env next to the compose file.
    const composeEnv = fs.readFileSync(path.join(wt, "docker/.env"), "utf-8");
    expect(composeEnv).toContain("API_URL=http://localhost:23001\n");
    expect(composeEnv).toContain("API_PORT=23001\n");
    expect(composeEnv).toContain(`COMPOSE_PROJECT_NAME=${project}\n`);
    // And COMPOSE_FILE from the directory it is run in.
    expect(fs.readFileSync(path.join(wt, ".env"), "utf-8")).toContain(`COMPOSE_FILE='${file}'`);
    expect(git(wt, "status", "--porcelain")).toBe("");
  });

  it("merges the configured compose files, in order", async () => {
    write(root, "docker/dev.yml", 'services:\n  api:\n    ports:\n      - "9229:9229"\n  mail:\n    image: mailhog\n    ports:\n      - "8025:8025"\n');
    write(root, ".wtcrc.json", JSON.stringify({ composeFile: ["docker/compose.yml", "docker/dev.yml"] }));
    commitAll(root, "dev overlay");
    const two = addWorktree(root, base, "infra-two", "two");

    const result = await startWorktrees({ worktrees: ["two"], build: false }, silentReporter, io(root));

    const started = result.started[0];
    expect(Object.keys(started.ports)).toEqual(["API_PORT", "api:9229", "mail:8025"]);
    const files = [path.join(two, "docker/compose.yml"), path.join(two, "docker/dev.yml")];
    const override = overridePath(path.join(root, ".git"), started.project);
    expect(recordedCalls(base)[0].composeFile).toBe([...files, override].join(path.delimiter));
    expect(fs.readFileSync(override, "utf-8")).toContain(`- "${started.ports["mail:8025"]}:8025"`);
  });

  it("still knows its own COMPOSE_FILE on the next start, so configured files keep their remapped ports", async () => {
    write(root, "docker/dev.yml", 'services:\n  mail:\n    image: mailhog\n    ports:\n      - "8025:8025"\n');
    write(root, ".wtcrc.json", JSON.stringify({ composeFile: ["docker/compose.yml", "docker/dev.yml"] }));
    commitAll(root, "dev overlay");
    const two = addWorktree(root, base, "infra-two", "two");
    const first = await startWorktrees({ worktrees: ["two"], build: false }, silentReporter, io(root));
    expect(fs.readFileSync(path.join(two, ".env"), "utf-8")).toContain("COMPOSE_FILE=");

    const reporter = new CollectingReporter();
    const second = await startWorktrees({ worktrees: ["two"], build: false }, reporter, io(root));

    expect(second.started[0].ports).toEqual(first.started[0].ports);
    expect(Object.keys(second.started[0].ports)).toContain("mail:8025");
    expect(reporter.lines.filter((l) => l.includes("so wtc does not remap"))).toEqual([]);
    // The list, which syncs nothing, reads the same .env.
    const { listWorktrees } = await import("../../src/core/list.js");
    const row = listWorktrees(io(root), { worktrees: ["two"] }).rows[0];
    expect(row.ports).toEqual(first.started[0].ports);
  });

  it("commands that need no compose file carry on when it cannot be located", async () => {
    fs.rmSync(path.join(root, ".wtcrc.json"), { force: true });
    write(root, "deploy/docker-compose.yml", "services: {}\n");

    // Two candidates and no config: start must not guess…
    expect(() => buildContext({}, { cwd: root })).toThrow(/several elsewhere/);
    // …but promote, clean and prune never needed a compose file.
    const ctx = buildContext({}, { cwd: root, allowMissingCompose: true });
    expect(ctx.hasComposeFile).toBe(false);
    expect(ctx.warnings.join("\n")).toMatch(/several elsewhere: docker\/compose\.yml, deploy\/docker-compose\.yml/);
  });

  it("doctor reads the same compose files", async () => {
    write(root, ".wtcrc.json", JSON.stringify({ composeFile: "docker/compose.yml" }));

    const report = await doctor({ live: false, cwd: root });

    expect(report.checks.map((c) => c.title)).toContain("docker/compose.yml: 1 service(s)");
  });

  it("doctor knows wtc's own COMPOSE_FILE for configured files, as start does", async () => {
    write(root, "docker/dev.yml", 'services:\n  mail:\n    image: mailhog\n    ports:\n      - "8025:8025"\n');
    write(root, ".wtcrc.json", JSON.stringify({ composeFile: ["docker/compose.yml", "docker/dev.yml"] }));
    commitAll(root, "dev overlay");
    const two = addWorktree(root, base, "infra-two", "two");
    await startWorktrees({ worktrees: ["two"], build: false }, silentReporter, io(root));
    // A shell that loaded the worktree's env file (direnv) carries its COMPOSE_FILE.
    process.env.COMPOSE_FILE = recordedCalls(base)[0].composeFile!;

    const report = await doctor({ live: false, cwd: two });

    expect(report.checks.map((c) => c.title)).not.toContain("Runtime remapping unavailable");
  });

  it("takes a stack down by its project when its compose file is gone", async () => {
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));
    fs.rmSync(path.join(root, "docker/compose.yml"));
    expect(() => buildContext({}, { cwd: root })).toThrow(/No compose file found/);

    const result = await downWorktrees({ worktrees: ["feat"] }, silentReporter, io(root));

    expect(result.removed.map((r) => r.project)).toEqual([project]);
    expect(recordedCalls(base).at(-1)!.args).toBe(`-p ${project} down -v --remove-orphans`);
  });

  it("fills the .env of a compose directory whose name starts with two dots", async () => {
    write(root, "..stack/compose.yml", 'services:\n  api:\n    image: node\n    ports:\n      - "${API_PORT:-3000}:3000"\n');
    write(root, ".wtcrc.json", JSON.stringify({ composeFile: "..stack/compose.yml" }));
    commitAll(root, "odd directory");
    write(root, "..stack/.env", "API_URL=http://localhost:3000\n");
    const odd = addWorktree(root, base, "infra-odd", "odd");

    await startWorktrees({ worktrees: ["odd"], build: false }, silentReporter, io(root));

    expect(fs.readFileSync(path.join(odd, "..stack/.env"), "utf-8")).toContain("API_PORT=23002\n");
  });

  it("gives a workspace that is the compose directory its overrides, and one port to a variable named twice", async () => {
    write(root, "package.json", JSON.stringify({ name: "infra", private: true, workspaces: ["docker"] }));
    write(root, "docker/package.json", JSON.stringify({ name: "docker" }));
    write(
      root,
      ".wtcrc.json",
      JSON.stringify({
        workspaces: ["docker"],
        workspaceEnvOverrides: { docker: { PUBLIC_API: "http://localhost:${API_PORT}" } },
        ports: { API_PORT: 4000, PORT: 5000 },
      }),
    );
    const reporter = new CollectingReporter();

    const result = await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root));

    expect(fs.readFileSync(path.join(wt, "docker/.env"), "utf-8")).toContain("PUBLIC_API=http://localhost:23001\n");
    // The compose file already publishes through ${API_PORT}: the variable has one value.
    expect(result.started[0].ports).toEqual({ API_PORT: 23001, PORT: 25001 });
    expect(reporter.lines.join("\n")).toMatch(/"ports\.API_PORT" is ignored: the compose file already publishes a port through \$\{API_PORT\}/);
  });

  it("finds the compose command past compose's own options, and a dry run", () => {
    expect(composeSubcommand(["down", "-v"])).toEqual({ command: "down", dryRun: false });
    expect(composeSubcommand(["--ansi", "never", "down"])).toEqual({ command: "down", dryRun: false });
    expect(composeSubcommand(["--progress=plain", "--profile", "debug", "up", "down"])).toEqual({ command: "up", dryRun: false });
    expect(composeSubcommand(["--dry-run", "down"])).toEqual({ command: "down", dryRun: true });
    expect(composeSubcommand(["--help"])).toEqual({ command: null, dryRun: false });
  });

  it("gives up on a compose command that ignores being stopped, instead of waiting for it", async () => {
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));
    engine.setComposeHook(
      'module.exports = (args) => { if (args.includes("exec")) { process.on("SIGTERM", () => {}); require("child_process").execSync("sleep 30"); } };',
    );
    const call = resolveStackCall("feat", io(root));
    const started = Date.now();

    await expect(runCaptured(call, ["exec", "-T", "api", "sleep", "30"], { timeoutMs: 200, killGraceMs: 200 })).rejects.toThrow(
      /timed out/,
    );

    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("fails clearly when the configured compose file is missing", () => {
    write(root, ".wtcrc.json", JSON.stringify({ composeFile: "docker/nope.yml" }));
    expect(() => buildContext({}, { cwd: root })).toThrow(/"composeFile" entry "docker\/nope\.yml" does not exist/);
  });
});

describe("which worktrees a command acts on", () => {
  let base: string;
  let root: string;
  let a: string;

  beforeEach(() => {
    ({ base, root } = makeRepo("scope"));
    write(root, "compose.yaml", "services:\n  web:\n    image: nginx\n");
    commitAll(root, "compose");
    a = addWorktree(root, base, "scope-a", "a");
    addWorktree(root, base, "scope-b", "b");
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("is the named ones, else the one it runs in, else all of them", () => {
    const worktrees = buildContext({}, { cwd: root, readOnly: true }).worktrees;
    const branches = (scope: ReturnType<typeof selectScope>) => scope.targets.map((w) => w.branch);

    expect(branches(selectScope(worktrees, ["b"], a))).toEqual(["b"]);
    const inside = selectScope(worktrees, undefined, path.join(a));
    expect(branches(inside)).toEqual(["a"]);
    expect(inside.implicit?.branch).toBe("a");
    // A subdirectory of the worktree is still that worktree.
    fs.mkdirSync(path.join(a, "src/deep"), { recursive: true });
    expect(branches(selectScope(worktrees, [], path.join(a, "src/deep")))).toEqual(["a"]);
    expect(branches(selectScope(worktrees, undefined, a, true))).toEqual(["a", "b"]);
    const fromMain = selectScope(worktrees, undefined, root);
    expect(branches(fromMain)).toEqual(["a", "b"]);
    expect(fromMain.implicit).toBeNull();
  });
});

describe("config validation", () => {
  it("accepts the new keys in their valid forms", () => {
    expect(() =>
      resolveConfig(
        {
          composeFile: ["a.yml", "b.yml"],
          services: ["web"],
          shared: ["search"],
          seedVolumes: ["dbdata"],
          ports: { PORT: 3000, VITE_PORT: 3099 },
          rewriteEnvPorts: false,
        },
        {},
      ),
    ).not.toThrow();
    expect(() => resolveConfig({ composeFile: "docker/compose.yml", seedVolumes: true }, {})).not.toThrow();
  });

  it("rejects malformed values with a message that says what is expected", () => {
    const bad = (config: unknown) => () => resolveConfig(config as never, {});
    expect(bad({ ports: { port: 3000 } })).toThrow(/"port" is not an upper-case variable name/);
    expect(bad({ ports: { PORT: "3000" } })).toThrow(/Invalid "ports\.PORT": expected a port number/);
    expect(bad({ ports: { PORT: 70000 } })).toThrow(/Invalid "ports\.PORT"/);
    expect(bad({ ports: [3000] })).toThrow(/Invalid "ports" config/);
    expect(bad({ services: "web" })).toThrow(/Invalid "services" config: expected an array of service names/);
    expect(bad({ shared: [""] })).toThrow(/Invalid "shared" config/);
    expect(bad({ seedVolumes: "all" })).toThrow(/Invalid "seedVolumes" config/);
    expect(bad({ rewriteEnvPorts: "no" })).toThrow(/Invalid "rewriteEnvPorts" config/);
    expect(bad({ composeFile: [] })).toThrow(/Invalid "composeFile" config/);
  });
});
