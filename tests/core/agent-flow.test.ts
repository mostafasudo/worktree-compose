import fs from "node:fs";
import path from "node:path";
import { startWorktrees } from "../../src/core/start.js";
import { stopWorktrees } from "../../src/core/stop.js";
import { downWorktrees } from "../../src/core/down.js";
import { listWorktrees } from "../../src/core/list.js";
import { overridePath } from "../../src/compose/override.js";
import { peekState } from "../../src/state/registry.js";
import { CollectingReporter, silentReporter } from "../../src/utils/log.js";
import { addWorktree, commitAll, git, makeRepo, write } from "../helpers/git.js";
import { installFakeEngine, podmanContainer, recordedCalls, remapHook } from "../helpers/fake-engine.js";

const COMPOSE = [
  "services:",
  "  web:",
  "    image: nginx",
  "    container_name: web",
  "    ports:",
  '      - "8080:80"',
  "    volumes:",
  "      - ./certs:/etc/certs",
  "    env_file:",
  "      - ./config/local.env",
  "  api:",
  "    image: node",
  "    ports:",
  '      - "${API_PORT:-3000}:3000"',
  "  db:",
  "    image: postgres",
  "    ports:",
  '      - "${DB_PORT:-5432}:5432"',
  "",
].join("\n");

/** Never busy: tests that are not about the host's ports must not depend on them. */
const free = async () => false;

describe("a worktree's stack, as an agent working in that worktree uses it (fake engine)", () => {
  let base: string;
  let root: string;
  let wt: string;
  let other: string;
  let engine: ReturnType<typeof installFakeEngine>;
  let savedComposeFile: string | undefined;
  const project = "flow-wt-1-feat";
  const io = (cwd: string, portProbe: (port: number) => Promise<boolean> = free) => ({ live: false, cwd, portProbe });
  const override = () => overridePath(path.join(root, ".git"), project);
  const read = (file: string) => fs.readFileSync(file, "utf-8");

  beforeEach(() => {
    savedComposeFile = process.env.COMPOSE_FILE;
    delete process.env.COMPOSE_FILE;
    ({ base, root } = makeRepo("flow"));
    write(root, "compose.yaml", COMPOSE);
    write(root, ".gitignore", ".env\n.env.local\n/certs/\n/config/local.env\n/secrets/\n");
    write(root, ".env.development", "BASE_URL=https://localhost:8080\nAPI_URL=http://localhost:3000/v1\nMODE=dev\n");
    commitAll(root, "project");
    // What only the main checkout has: git cannot bring these into a worktree.
    write(root, ".env", "SECRET=main\nDATABASE_URL=postgres://app@localhost:5432/app\nDB_PORT=5432\n");
    write(root, ".env.local", "TOKEN=abc\nWEBHOOK=https://app.localhost:8080/hook\n");
    write(root, "certs/dev.pem", "cert\n");
    write(root, "config/local.env", "FLAG=1\n");
    wt = addWorktree(root, base, "flow-feat", "feat");
    other = addWorktree(root, base, "flow-other", "other");
    engine = installFakeEngine(base);
    engine.setComposeHook(remapHook(base));
  });

  afterEach(() => {
    engine.restore();
    if (savedComposeFile === undefined) delete process.env.COMPOSE_FILE;
    else process.env.COMPOSE_FILE = savedComposeFile;
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("acts on the worktree it runs in when none is named, and on every worktree with all", async () => {
    const reporter = new CollectingReporter();
    const inside = await startWorktrees({ build: false }, reporter, io(path.join(wt)));
    expect(inside.started.map((s) => s.branch)).toEqual(["feat"]);
    expect(reporter.lines).toContain("No worktree named: acting on the current one (1: feat). Pass --all for every worktree.");

    const all = await startWorktrees({ build: false, all: true }, silentReporter, io(wt));
    expect(all.started.map((s) => s.branch)).toEqual(["feat", "other"]);

    // From the main checkout nothing is "the current worktree": every one, as before.
    const fromMain = await startWorktrees({ build: false }, silentReporter, io(root));
    expect(fromMain.started.map((s) => s.branch)).toEqual(["feat", "other"]);

    const stopped = await stopWorktrees({}, silentReporter, io(other));
    expect(stopped.stopped.map((s) => s.branch)).toEqual(["other"]);
  });

  it("leaves nothing of its own in git status, and never touches a file the branch tracks", async () => {
    const before = read(path.join(wt, ".env.development"));

    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));

    expect(git(wt, "status", "--porcelain")).toBe("");
    expect(read(path.join(wt, ".env.development"))).toBe(before);
    expect(read(path.join(wt, "compose.yaml"))).toBe(COMPOSE);
    // The main checkout is as it was, too.
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  it("copies the untracked files the stack reads, and never over one the worktree has", async () => {
    write(root, ".worktreeinclude", "secrets/*.key\n");
    write(root, "secrets/dev.key", "key\n");
    write(root, "secrets/notes.txt", "not listed\n");
    write(wt, "config/local.env", "FLAG=mine\n");
    const reporter = new CollectingReporter();

    await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root));

    // The bind-mounted directory and the listed secret arrive; the worktree's own env_file stays.
    expect(read(path.join(wt, "certs/dev.pem"))).toBe("cert\n");
    expect(read(path.join(wt, "secrets/dev.key"))).toBe("key\n");
    expect(fs.existsSync(path.join(wt, "secrets/notes.txt"))).toBe(false);
    expect(read(path.join(wt, "config/local.env"))).toBe("FLAG=mine\n");
    expect(reporter.lines.join("\n")).toMatch(
      /Copied untracked files the stack needs from the main checkout: certs\/, secrets\/dev\.key/,
    );
  });

  it("replaces the empty directory the engine leaves where a bind-mounted file is missing", async () => {
    // What a failed first start leaves: the engine created `config/local.env` as a directory.
    fs.mkdirSync(path.join(wt, "config/local.env"), { recursive: true });

    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));

    expect(read(path.join(wt, "config/local.env"))).toBe("FLAG=1\n");
  });

  it("starts all the same when a file it would copy unasked cannot be written, and says which", async () => {
    // What the engine leaves, as root, for a bind mount that was missing: a directory nobody else can enter.
    const certs = path.join(wt, "certs");
    fs.mkdirSync(certs);
    fs.chmodSync(certs, 0o000);
    const reporter = new CollectingReporter();
    try {
      // Root reads any directory: nothing to see there.
      if (process.getuid?.() === 0) return;

      const result = await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root));

      expect(result.started).toHaveLength(1);
      expect(reporter.lines.join("\n")).toMatch(/Could not copy certs from the main checkout: .*EACCES/);
      expect(read(path.join(wt, "config/local.env"))).toBe("FLAG=1\n");
    } finally {
      fs.chmodSync(certs, 0o755);
    }
  });

  it("runs the branch's own compose file: a service the branch added gets its ports, and the file stays", async () => {
    const own = COMPOSE + '  worker:\n    image: node\n    container_name: worker\n    ports:\n      - "9229:9229"\n';
    write(wt, "compose.yaml", own);
    commitAll(wt, "add a worker");
    const reporter = new CollectingReporter();

    const result = await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root));

    expect(read(path.join(wt, "compose.yaml"))).toBe(own);
    expect(git(wt, "status", "--porcelain")).toBe("");
    expect(result.started[0].ports).toEqual({ API_PORT: 23001, DB_PORT: 25433, "web:8080": 28081, "worker:9229": 29230 });
    const yaml = read(override());
    expect(yaml).toContain('- "29230:9229"');
    expect(yaml).toMatch(/worker:\n(.*\n)*?\s+container_name: !reset null/);
    expect(reporter.lines).toContain("Compose file: this worktree's own (it differs from the main checkout's)");
    // The other worktree still runs the main checkout's version.
    expect(listWorktrees(io(root)).rows[1].ports).toEqual({ API_PORT: 23002, DB_PORT: 25434, "web:8080": 28082 });
  });

  it("keeps a stack's ports, moves one that something else took, and never gives two stacks the same", async () => {
    const taken = new Set([23001]);
    const reporter = new CollectingReporter();

    const first = await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root, async (p) => taken.has(p)));
    expect(first.started[0].ports).toEqual({ API_PORT: 23002, DB_PORT: 25433, "web:8080": 28081 });
    expect(peekState(path.join(root, ".git"))!.worktrees[0].ports).toEqual(first.started[0].ports);

    // The second worktree's formula port for the API is the one the first now holds.
    const second = await startWorktrees({ worktrees: ["other"], build: false }, silentReporter, io(root));
    expect(second.started[0].ports).toEqual({ API_PORT: 23003, DB_PORT: 25434, "web:8080": 28082 });

    // 23001 is free again: the stack keeps what it has (a port only moves when it must).
    const again = await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));
    expect(again.started[0].ports).toEqual(first.started[0].ports);

    // Something takes the database port while the stack is down: it moves, and start says so.
    taken.clear();
    taken.add(25433);
    const moved = new CollectingReporter();
    const third = await startWorktrees({ worktrees: ["feat"], build: false }, moved, io(root, async (p) => taken.has(p)));
    expect(third.started[0].ports.DB_PORT).toBe(25435);
    expect(moved.lines).toContain("Port DB_PORT moved from 25433 to 25435: 25433 is in use by something else.");
    // The env file follows.
    expect(read(path.join(wt, ".env"))).toContain("DATABASE_URL=postgres://app@localhost:25435/app");
  });

  it("does not move the ports a running stack holds itself", async () => {
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));
    engine.setContainers([podmanContainer(project, "running", wt, { service: "api", ports: [23001, 25433, 28081] })]);

    // Everything looks busy on the host, because the stack itself is listening.
    const result = await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root, async () => true));

    expect(result.started[0].ports).toEqual({ API_PORT: 23001, DB_PORT: 25433, "web:8080": 28081 });
  });

  it("points localhost values at the worktree's ports in the env files it copies", async () => {
    write(wt, ".env.local", "TOKEN=mine\nWEBHOOK=https://app.localhost:8080/hook\n");
    const reporter = new CollectingReporter();

    await startWorktrees({ worktrees: ["feat", "other"], build: false }, reporter, io(root));

    const env = read(path.join(wt, ".env"));
    expect(env).toContain("SECRET=main\n");
    expect(env).toContain("DATABASE_URL=postgres://app@localhost:25433/app\n");
    expect(env).toContain("DB_PORT=25433\n");
    expect(env).toContain("WTC_WEB_PORT=28081\n");
    // `.env.local`: the worktree's own lines are not touched; where there was none it is copied and rewritten.
    const mine = read(path.join(wt, ".env.local"));
    expect(mine.startsWith("TOKEN=mine\nWEBHOOK=https://app.localhost:8080/hook\n")).toBe(true);
    const copy = read(path.join(other, ".env.local"));
    expect(copy.startsWith("TOKEN=abc\nWEBHOOK=https://app.localhost:28082/hook\n")).toBe(true);
    // Both also carry, in wtc's block, the values of the tracked `.env.development` that follow the
    // worktree's ports: `.env.local` is the file loaders read on top of every mode's.
    expect(mine).toContain("# --- wtc port overrides ---\nBASE_URL=https://localhost:28081\nAPI_URL=http://localhost:23001/v1\n# --- end wtc ---");
    expect(copy).toContain("BASE_URL=https://localhost:28082\n");
    expect(reporter.lines).toContain(
      "Also wrote BASE_URL, API_URL to .env.local, which env loaders read on top of every mode's file.",
    );
    expect(reporter.lines).toContain("Pointed DATABASE_URL in .env at this worktree's ports.");
    // The main checkout's files are never written.
    expect(read(path.join(root, ".env"))).toBe("SECRET=main\nDATABASE_URL=postgres://app@localhost:5432/app\nDB_PORT=5432\n");
  });

  it("leaves localhost values alone with rewriteEnvPorts: false", async () => {
    write(root, ".wtcrc.json", JSON.stringify({ rewriteEnvPorts: false }));

    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));

    expect(read(path.join(wt, ".env"))).toContain("DATABASE_URL=postgres://app@localhost:5432/app\n");
    expect(read(path.join(wt, ".env.local"))).toContain("https://app.localhost:8080/hook");
  });

  it("writes a tracked env file's values to its .local sibling, kept out of git status", async () => {
    write(root, ".wtcrc.json", JSON.stringify({ envFile: ".env.development", envOverrides: { PUBLIC: "http://localhost:${WTC_WEB_PORT}" } }));
    const reporter = new CollectingReporter();

    await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root));

    expect(read(path.join(wt, ".env.development"))).toBe("BASE_URL=https://localhost:8080\nAPI_URL=http://localhost:3000/v1\nMODE=dev\n");
    const local = read(path.join(wt, ".env.development.local"));
    expect(local).toContain(`COMPOSE_PROJECT_NAME=${project}\n`);
    expect(local).toContain("BASE_URL=https://localhost:28081\n");
    expect(local).toContain("API_URL=http://localhost:23001/v1\n");
    expect(local).toContain("PUBLIC=http://localhost:28081\n");
    expect(local).not.toContain("MODE=");
    expect(git(wt, "status", "--porcelain")).toBe("");
    expect(read(path.join(root, ".git/info/exclude"))).toContain("/.env.development.local");
    expect(reporter.lines.join("\n")).toMatch(
      /\.env\.development is tracked by git, so wtc leaves it as it is and writes this worktree's values to \.env\.development\.local \(BASE_URL, API_URL\)/,
    );
  });

  it("keeps a .local file the user wrote visible to git, so clean never takes the worktree for empty", async () => {
    // The tracked .env.development's values go to its .local sibling: here one the user made.
    write(wt, ".env.development.local", "MINE=1\n");

    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));

    const local = read(path.join(wt, ".env.development.local"));
    expect(local).toContain("MINE=1\n");
    expect(local).toContain("BASE_URL=https://localhost:28081\n");
    expect(git(wt, "status", "--porcelain")).toBe("?? .env.development.local");
    const exclude = path.join(root, ".git/info/exclude");
    expect(fs.existsSync(exclude) ? read(exclude) : "").not.toContain(".env.development.local");
  });

  it("treats an env file it copied for a service's env_file as its own: ports rewritten, recorded, out of git status", async () => {
    write(root, "compose.yaml", COMPOSE.replace("      - ./config/local.env", "      - .env.docker"));
    commitAll(root, "env_file is an untracked env file");
    write(root, ".env.docker", "API=http://localhost:3000\nFLAG=1\n");
    const fresh = addWorktree(root, base, "flow-docker", "docker");

    const result = await startWorktrees({ worktrees: ["docker"], build: false }, silentReporter, io(root));

    const started = result.started[0];
    expect(read(path.join(fresh, ".env.docker"))).toBe(`API=http://localhost:${started.ports.API_PORT}\nFLAG=1\n`);
    expect(peekState(path.join(root, ".git"))!.worktrees.find((r) => r.project === started.project)!.envFiles).toContain(".env.docker");
    expect(git(fresh, "status", "--porcelain")).toBe("");
    // The main checkout's file is never touched.
    expect(read(path.join(root, ".env.docker"))).toBe("API=http://localhost:3000\nFLAG=1\n");
  });

  it("gives a tracked env file's .local sibling its place in a service's env_file list, so a later file keeps the last word", async () => {
    write(root, "compose.yaml", COMPOSE.replace("      - ./config/local.env", "      - .env.development\n      - ./config/local.env"));
    commitAll(root, "two env files");
    const fresh = addWorktree(root, base, "flow-order", "order");

    const result = await startWorktrees({ worktrees: ["order"], build: false }, silentReporter, io(root));

    const yaml = read(overridePath(path.join(root, ".git"), result.started[0].project));
    expect(yaml).toContain(
      [
        "    env_file: !override",
        `      - "${path.join(fresh, ".env.development")}"`,
        `      - "${path.join(fresh, ".env.development.local")}"`,
        `      - "${path.join(fresh, "config/local.env")}"`,
      ].join("\n"),
    );
  });

  it("lets a service read the .local sibling of a tracked env_file", async () => {
    write(root, "compose.yaml", COMPOSE.replace("      - ./config/local.env", "      - .env.development"));
    commitAll(root, "env_file is the tracked env file");
    const fresh = addWorktree(root, base, "flow-fresh", "fresh");

    const result = await startWorktrees({ worktrees: ["fresh"], build: false }, silentReporter, io(root));

    const started = result.started[0];
    const yaml = read(overridePath(path.join(root, ".git"), started.project));
    expect(yaml).toContain(`env_file:\n      - "${path.join(fresh, ".env.development.local")}"`);
    expect(read(path.join(fresh, ".env.development.local"))).toContain(
      `BASE_URL=https://localhost:${started.ports["web:8080"]}`,
    );
  });

  it("warns about an override that names a port variable wtc does not have", async () => {
    write(root, ".wtcrc.json", JSON.stringify({ envOverrides: { PUBLIC: "http://localhost:${WEB_PORT}", OTHER: "${HOME_DIR}/x" } }));
    const reporter = new CollectingReporter();

    await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root));

    const warning = reporter.lines.find((l) => l.includes("Override PUBLIC"));
    expect(warning).toMatch(/uses \$\{WEB_PORT\}, which wtc does not know/);
    expect(warning).toMatch(/\$\{WTC_WEB_PORT\}/);
    expect(reporter.lines.some((l) => l.includes("Override OTHER"))).toBe(false);
  });

  it("allocates the config's ports for processes outside compose", async () => {
    write(root, ".wtcrc.json", JSON.stringify({ ports: { PORT: 3900, VITE_PORT: 3999 }, envOverrides: { APP_URL: "http://localhost:${PORT}" } }));

    const result = await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));

    expect(result.started[0].ports).toMatchObject({ PORT: 23901, VITE_PORT: 24000 });
    const env = read(path.join(wt, ".env"));
    expect(env).toContain("PORT=23901\n");
    expect(env).toContain("APP_URL=http://localhost:23901\n");
    const row = listWorktrees(io(root), { worktrees: ["feat"] }).rows[0];
    expect(row.services.find((s) => s.name === "(host)")?.ports.map((p) => p.host)).toEqual([23901, 24000]);
  });

  it("brings up only the services asked for, remembers them, and forgets them with allServices", async () => {
    const reporter = new CollectingReporter();
    const first = await startWorktrees({ worktrees: ["feat"], build: false, services: ["api"] }, reporter, io(root));
    expect(first.started[0].services).toEqual(["api"]);
    expect(reporter.lines).toContain("Services: api (and what they depend on)");

    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));
    await startWorktrees({ worktrees: ["feat"], build: false, allServices: true }, silentReporter, io(root));
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));

    expect(recordedCalls(base).map((c) => c.args)).toEqual([
      `-p ${project} up -d api`,
      `-p ${project} up -d api`,
      `-p ${project} up -d`,
      `-p ${project} up -d`,
    ]);
    await expect(
      startWorktrees({ worktrees: ["feat"], build: false, services: ["nope"] }, silentReporter, io(root)),
    ).rejects.toThrow(/Unknown service "nope"\. Services: api, db, web\./);
  });

  it("uses the config's services by default", async () => {
    write(root, ".wtcrc.json", JSON.stringify({ services: ["web", "db"] }));

    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));

    expect(recordedCalls(base)[0].args).toBe(`-p ${project} up -d web db`);
  });

  it("exports the worktree's ports to compose, generated names included", async () => {
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));

    expect(recordedCalls(base)[0].env).toEqual({
      COMPOSE_PROJECT_NAME: project,
      API_PORT: "23001",
      DB_PORT: "25433",
      WTC_WEB_PORT: "28081",
    });
  });

  it("down removes one worktree's stack and nobody else's; from the main checkout it must be named", async () => {
    await startWorktrees({ build: false }, silentReporter, io(root));

    await expect(downWorktrees({}, silentReporter, io(root))).rejects.toThrow(
      /Name the worktrees whose stack to remove .* or pass --all/,
    );
    const reporter = new CollectingReporter();
    const result = await downWorktrees({}, reporter, io(wt));

    expect(result.removed.map((r) => r.project)).toEqual([project]);
    expect(recordedCalls(base).filter((c) => c.args.includes("down")).map((c) => c.args)).toEqual([
      `-p ${project} down -v --remove-orphans`,
    ]);
    // The worktree keeps its index and its ports for the next start.
    const record = peekState(path.join(root, ".git"))!.worktrees.find((r) => r.project === project)!;
    expect(record.index).toBe(1);
    expect(record.ports).toEqual({ API_PORT: 23001, DB_PORT: 25433, "web:8080": 28081 });

    await downWorktrees({ worktrees: ["other"], keepVolumes: true }, silentReporter, io(root));
    expect(recordedCalls(base).at(-1)!.args).toBe("-p flow-wt-2-other down --remove-orphans");
    // The reminder says what will happen to the data, with and without --keep-volumes.
    await expect(downWorktrees({ keepVolumes: true }, silentReporter, io(root))).rejects.toThrow(/Its volumes are kept\./);
    await expect(downWorktrees({}, silentReporter, io(root))).rejects.toThrow(/deletes its volumes \(its data\)/);
  });

  it("waits until every service is ready, and says which one is not, with its logs", async () => {
    engine.setContainers([
      podmanContainer(project, "running", wt, { service: "web", status: "Up 3 seconds (healthy)" }),
      podmanContainer(project, "exited", wt, { service: "migrate", status: "Exited (0) 2 seconds ago" }),
      podmanContainer(project, "running", wt, { service: "db" }),
    ]);
    const ok = await startWorktrees({ worktrees: ["feat"], build: false, wait: true }, silentReporter, io(root));
    expect(ok.started[0].ready).toBe(true);

    engine.setContainers([
      podmanContainer(project, "running", wt, { service: "web", status: "Up 3 seconds (unhealthy)" }),
      podmanContainer(project, "exited", wt, { service: "api", status: "Exited (1) 2 seconds ago" }),
      podmanContainer(project, "running", wt, { service: "db" }),
    ]);
    engine.setComposeHook(`
module.exports = (args) => {
  if (args.includes("config")) { process.stdout.write('services:\\n  probe:\\n    image: x\\n    ports:\\n    - "2:1"\\n'); return; }
  if (args.includes("logs")) console.log(args[args.length - 1] + " | boom: cannot connect");
};`);

    const failure = await startWorktrees({ worktrees: ["feat"], build: false, wait: true }, silentReporter, io(root)).catch(
      (err: Error) => err.message,
    );

    expect(failure).toMatch(/Worktree 1 \(feat\) started, but is not ready: api: exited \(1\), web: unhealthy\./);
    expect(failure).toContain("--- api: last 15 log lines ---\napi | boom: cannot connect");
    expect(failure).toContain("--- web: last 15 log lines ---\nweb | boom: cannot connect");
  });

  it("with a selection, judges only the services it brought up: the rest are stopped on purpose", async () => {
    // What a full stack looks like after `stop`, then `start --service api`: web was killed and stays down.
    engine.setContainers([
      podmanContainer(project, "running", wt, { service: "api" }),
      podmanContainer(project, "exited", wt, { service: "web", status: "Exited (137) 5 seconds ago" }),
    ]);

    const result = await startWorktrees(
      { worktrees: ["feat"], build: false, services: ["api"], wait: true },
      silentReporter,
      io(root),
    );

    expect(result.started[0].ready).toBe(true);
    const row = listWorktrees(io(root), { worktrees: ["feat"] }).rows[0];
    expect(row.health).toBe("healthy");
    expect(row.services.find((s) => s.name === "web")).toMatchObject({ state: "exited", exitCode: 137 });

    // Without a selection the same containers mean the stack is not up.
    await expect(
      startWorktrees({ worktrees: ["feat"], build: false, allServices: true, wait: true }, silentReporter, io(root)),
    ).rejects.toThrow(/not ready: web: exited \(137\)/);
  });

  it("gives a port the stack held a moment to be released before moving it (a restart)", async () => {
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));
    // Right after `compose stop` the engine still holds 23001; then it lets go.
    let answers = 0;
    const releasing = async (port: number) => port === 23001 && answers++ < 2;
    const reporter = new CollectingReporter();

    const result = await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root, releasing));

    expect(result.started[0].ports.API_PORT).toBe(23001);
    expect(reporter.lines.filter((l) => l.includes("moved"))).toEqual([]);
  });

  it("clears the values it wrote for a tracked env file once the file no longer needs them", async () => {
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));
    expect(read(path.join(wt, ".env.development.local"))).toContain("BASE_URL=https://localhost:28081");

    // The branch stops pointing at localhost.
    write(wt, ".env.development", "BASE_URL=https://web\nAPI_URL=http://api:3000/v1\nMODE=dev\n");
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));

    expect(read(path.join(wt, ".env.development.local"))).not.toContain("BASE_URL");
  });

  it("never overrides what a .env.local already says with a tracked file's rewritten value", async () => {
    // The tracked root `.env` points at localhost; `.env.local` files override it on purpose.
    write(root, ".gitignore", ".env.local\n/certs/\n/config/local.env\n");
    git(root, "add", "-f", ".env", ".gitignore");
    git(root, "commit", "-q", "-m", "track .env");
    write(root, ".env.local", "DATABASE_URL=postgres://staging.example.com/app\nTOKEN=abc\n");
    const mine = addWorktree(root, base, "flow-mine", "mine");
    const copied = addWorktree(root, base, "flow-copied", "copied");
    write(mine, ".env.local", "DATABASE_URL=postgres://my-tunnel.example.dev/app\n");

    await startWorktrees({ worktrees: ["mine", "copied"], build: false }, silentReporter, io(root));

    // The user's own file keeps its value; wtc only adds its block (project name, ports).
    const own = read(path.join(mine, ".env.local"));
    expect(own).toContain("DATABASE_URL=postgres://my-tunnel.example.dev/app\n");
    expect(own).toContain("COMPOSE_PROJECT_NAME=");
    expect(own).not.toMatch(/DATABASE_URL=.*localhost/);
    // The copy of the main checkout's file keeps the main checkout's override too.
    expect(read(path.join(copied, ".env.local"))).toContain("DATABASE_URL=postgres://staging.example.com/app\n");
    // A file that was the user's is not recorded as wtc's; one wtc copied is.
    const records = peekState(path.join(root, ".git"))!.worktrees;
    // (`.env.development.local` is wtc's in both: it created that one for the tracked `.env.development`.)
    expect(records.find((r) => r.path === mine)!.envFiles).toEqual([".env.development.local"]);
    expect(records.find((r) => r.path === copied)!.envFiles!.sort()).toEqual([".env.development.local", ".env.local"]);
    expect(git(mine, "status", "--porcelain")).toBe("");
  });

  it("copies nothing into a directory the worktree already has, and never a service's data", async () => {
    write(
      root,
      "compose.yaml",
      COMPOSE.replace("      - ./certs:/etc/certs", "      - ./certs:/etc/certs\n      - ./storage:/var/lib/app\n      - ./local.sqlite3:/app/db.sqlite3"),
    );
    write(root, ".gitignore", ".env\n.env.local\n/certs/\n/config/local.env\n/storage/\n/local.sqlite3\n");
    commitAll(root, "data mounts");
    write(root, "certs/extra.pem", "main only\n");
    write(root, "storage/blob.bin", "main data\n");
    write(root, "local.sqlite3", "main db\n");
    const fresh = addWorktree(root, base, "flow-data", "data");
    write(fresh, "certs/own.pem", "the worktree's own\n");
    const reporter = new CollectingReporter();

    await startWorktrees({ worktrees: ["data"], build: false }, reporter, io(root));

    // The worktree's certs directory is its own: the main checkout's files are not mixed in.
    expect(fs.readdirSync(path.join(fresh, "certs"))).toEqual(["own.pem"]);
    expect(fs.existsSync(path.join(fresh, "storage"))).toBe(false);
    expect(fs.existsSync(path.join(fresh, "local.sqlite3"))).toBe(false);
    const lines = reporter.lines.join("\n");
    expect(lines).toMatch(/storage is bind-mounted, untracked, and holds a service's data: not copied/);
    expect(lines).toMatch(/local\.sqlite3 is bind-mounted, untracked, and holds a service's data: not copied/);
  });

  (process.getuid?.() === 0 ? it.skip : it)("starts even when an untracked file it would copy cannot be read", async () => {
    write(root, "certs/locked.pem", "secret\n");
    fs.chmodSync(path.join(root, "certs/locked.pem"), 0o000);
    const reporter = new CollectingReporter();
    try {
      const result = await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root));
      expect(result.started).toHaveLength(1);
    } finally {
      fs.chmodSync(path.join(root, "certs/locked.pem"), 0o600);
    }
    expect(read(path.join(wt, "certs/dev.pem"))).toBe("cert\n");
    expect(reporter.lines.join("\n")).toMatch(/⚠ Could not copy certs\/locked\.pem from the main checkout/);
  });

  it("stays clear of a port another process recorded after this run looked at the registry", async () => {
    const { buildContext } = await import("../../src/context.js");
    const { assignStackPorts, stackAllocations, stackRemap } = await import("../../src/core/compose.js");
    const ctx = buildContext({}, { cwd: root, probeStacks: true });
    const feat = ctx.worktrees.find((w) => w.branch === "feat")!;
    const target = { project: feat.project, index: feat.index, dir: feat.path };
    // Meanwhile another wtc registers a worktree this context has never seen, holding the
    // port this stack's database would start from.
    const stateFile = path.join(root, ".git/wtc/state.json");
    const state = JSON.parse(read(stateFile));
    state.worktrees.push({
      path: path.join(base, "flow-late"),
      index: 9,
      project: "flow-wt-9-late",
      branch: "late",
      createdAt: "x",
      ports: { DB_PORT: 25433 },
    });
    fs.writeFileSync(stateFile, JSON.stringify(state));

    const assigned = await assignStackPorts(ctx, target, free);

    const { allocations } = stackAllocations(ctx, target, stackRemap(ctx, feat.path, feat.project).targets, {
      blocked: assigned.blocked,
    });
    expect(allocations.find((a) => a.envVar === "DB_PORT")!.port).not.toBe(25433);
    const recorded = JSON.parse(read(stateFile)).worktrees.find((r: { project: string }) => r.project === feat.project);
    expect(recorded.ports.DB_PORT).toBe(25434);
  });

  it("copies the untracked files of a folder git tracks only a placeholder in", async () => {
    // As many projects keep their local certificates: `certs/.gitkeep` is tracked, the certificates are not.
    write(root, ".gitignore", ".env\n.env.local\n/certs/*\n!/certs/.gitkeep\n/config/local.env\n");
    write(root, "certs/.gitkeep", "");
    git(root, "add", "-f", "certs/.gitkeep", ".gitignore");
    git(root, "commit", "-q", "-m", "keep certs/");
    const fresh = addWorktree(root, base, "flow-certs", "certs");
    expect(fs.readdirSync(path.join(fresh, "certs"))).toEqual([".gitkeep"]);

    await startWorktrees({ worktrees: ["certs"], build: false }, silentReporter, io(root));

    expect(fs.readdirSync(path.join(fresh, "certs")).sort()).toEqual([".gitkeep", "dev.pem"]);
    expect(git(fresh, "status", "--porcelain")).toBe("");

    // Once the worktree has untracked files of its own there, the folder is its own: nothing more is mixed in.
    write(root, "certs/later.pem", "added in main later\n");
    await startWorktrees({ worktrees: ["certs"], build: false }, silentReporter, io(root));
    expect(fs.readdirSync(path.join(fresh, "certs")).sort()).toEqual([".gitkeep", "dev.pem"]);
  });

  it("keeps a test or production file's values out of .env.local", async () => {
    write(root, ".env.test", "BASE_URL=https://localhost:8080\nDATABASE_URL=postgres://app@localhost:5432/app_test\n");
    write(root, ".env.production", "BASE_URL=https://app.example.com\n");
    git(root, "add", ".env.test", ".env.production");
    git(root, "commit", "-q", "-m", "more env files");
    const fresh = addWorktree(root, base, "flow-modes", "modes");

    const result = await startWorktrees({ worktrees: ["modes"], build: false }, silentReporter, io(root));

    const ports = result.started[0].ports;
    const local = read(path.join(fresh, ".env.local"));
    // Development's values follow the worktree, in the file read on top of every mode's.
    expect(local).toContain(`BASE_URL=https://localhost:${ports["web:8080"]}\n`);
    expect(local).toContain(`API_URL=http://localhost:${ports.API_PORT}/v1\n`);
    // The test database's URL belongs to test mode only: in its own sibling, never in `.env.local`.
    expect(local).not.toContain("app_test");
    expect(read(path.join(fresh, ".env.test.local"))).toContain(`DATABASE_URL=postgres://app@localhost:${ports.DB_PORT}/app_test`);
    expect(fs.existsSync(path.join(fresh, ".env.production.local"))).toBe(false);
    expect(git(fresh, "status", "--porcelain")).toBe("");
  });

  it("shows a stack whose one-shot service finished cleanly as up, and prefers the host-run app's URL", async () => {
    write(root, ".wtcrc.json", JSON.stringify({ ports: { PORT: 3900 } }));
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));
    engine.setContainers([
      podmanContainer(project, "running", wt, { service: "api", ports: [23001] }),
      podmanContainer(project, "running", wt, { service: "db" }),
      podmanContainer(project, "running", wt, { service: "web", ports: [28081] }),
      podmanContainer(project, "exited", wt, { service: "migrate", status: "Exited (0) 9 seconds ago" }),
    ]);

    const row = listWorktrees(io(root), { worktrees: ["feat"] }).rows[0];

    expect(row).toMatchObject({ status: "up", health: "healthy", running: 3, total: 4 });
    // `web` is a frontend by name: it wins. Without one, the app on the host would.
    expect(row.url).toBe("http://localhost:28081");
    const { pickUrl } = await import("../../src/core/list.js");
    const allocation = (serviceName: string, port: number, containerPort: number) => ({
      serviceName,
      envVar: null,
      port,
      containerPort,
      defaultPort: containerPort,
    });
    expect(pickUrl([allocation("api", 23001, 7000), allocation("(host)", 23901, 3900), allocation("mail", 28025, 8025)])).toBe(
      "http://localhost:23901",
    );
    expect(pickUrl([allocation("api", 23001, 7000), allocation("db", 25433, 5432)])).toBe("http://localhost:23001");
    expect(pickUrl([allocation("db", 25433, 5432)])).toBeNull();
  });

  it("does not call a stack up and healthy while a service it should run has no container", async () => {
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));
    engine.setContainers([
      podmanContainer(project, "running", wt, { service: "web", ports: [28081] }),
      podmanContainer(project, "running", wt, { service: "api", ports: [23001] }),
    ]);

    const row = listWorktrees(io(root), { worktrees: ["feat"] }).rows[0];

    expect(row).toMatchObject({ status: "partial", health: "unhealthy", running: 2, total: 2 });
    expect(row.services.find((s) => s.name === "db")).toMatchObject({ state: "down" });

    // Started with a selection, the services left out are not missing.
    await startWorktrees({ worktrees: ["feat"], build: false, services: ["web", "api"] }, silentReporter, io(root));
    expect(listWorktrees(io(root), { worktrees: ["feat"] }).rows[0]).toMatchObject({ status: "up", health: "healthy" });
  });

  it("lists each service with its state, health and ports", async () => {
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));
    engine.setContainers([
      podmanContainer(project, "running", wt, { service: "web", status: "Up 3 seconds (unhealthy)", ports: [28081] }),
      podmanContainer(project, "running", wt, { service: "api", ports: [23001] }),
      podmanContainer(project, "exited", wt, { service: "db", status: "Exited (2) 1 second ago" }),
    ]);

    const row = listWorktrees(io(root), { worktrees: ["feat"] }).rows[0];

    expect(row).toMatchObject({ status: "partial", health: "unhealthy", running: 2, total: 3, detached: false });
    expect(row.services).toEqual([
      { name: "web", state: "running", health: "unhealthy", exitCode: null, ports: [{ host: 28081, container: 80, url: "http://localhost:28081" }] },
      { name: "api", state: "running", health: null, exitCode: null, ports: [{ host: 23001, container: 3000, url: "http://localhost:23001" }] },
      // A database's port is not a web address.
      { name: "db", state: "exited", health: null, exitCode: 2, ports: [{ host: 25433, container: 5432, url: null }] },
    ]);
  });
});
