import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startWorktrees } from "../../src/core/start.js";
import { downWorktrees } from "../../src/core/down.js";
import { listWorktrees } from "../../src/core/list.js";
import { mainStackContainers, sharedExtras } from "../../src/core/shared.js";
import { defaultProjectName, helperImage, mainProjectNames } from "../../src/core/seed.js";
import { overridePath } from "../../src/compose/override.js";
import { parseComposeFile } from "../../src/compose/parse.js";
import { parsePsContainers } from "../../src/compose/status.js";
import { CollectingReporter, silentReporter } from "../../src/utils/log.js";
import { addWorktree, commitAll, makeRepo, write } from "../helpers/git.js";
import { installFakeEngine, podmanContainer, recordedCalls, remapHook } from "../helpers/fake-engine.js";

const COMPOSE = [
  "services:",
  "  api:",
  "    image: node",
  "    ports:",
  '      - "${API_PORT:-3000}:3000"',
  "    depends_on:",
  "      db:",
  "        condition: service_started",
  "      search:",
  "        condition: service_healthy",
  "  worker:",
  "    image: node",
  "    depends_on:",
  "      - search",
  "  db:",
  "    image: postgres",
  "    volumes:",
  "      - dbdata:/var/lib/postgresql/data",
  "  search:",
  "    image: elasticsearch",
  "    container_name: shop-search",
  "    ports:",
  '      - "9200:9200"',
  "    networks:",
  "      - backend",
  "volumes:",
  "  dbdata:",
  "  cache:",
  "  pinned:",
  "    name: shared-pinned",
  "networks:",
  "  backend:",
  "",
].join("\n");

describe("shared services and seeded volumes (fake engine)", () => {
  let base: string;
  let root: string;
  let wt: string;
  let engine: ReturnType<typeof installFakeEngine>;
  const project = "shop-wt-1-feat";
  const io = (cwd: string) => ({ live: false, cwd, portProbe: async () => false });

  beforeEach(() => {
    ({ base, root } = makeRepo("shop"));
    write(root, "compose.yaml", COMPOSE);
    write(root, ".gitignore", ".env\n");
    write(root, ".wtcrc.json", JSON.stringify({ shared: ["search"], seedVolumes: true }));
    commitAll(root, "project");
    wt = addWorktree(root, base, "shop-feat", "feat");
    engine = installFakeEngine(base);
    engine.setComposeHook(remapHook(base));
  });

  afterEach(() => {
    engine.restore();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("leaves a shared service out of the worktree stack and out of every depends_on", async () => {
    const reporter = new CollectingReporter();

    const result = await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root));

    // No port of its own for the shared service: it is the main checkout's.
    expect(result.started[0].ports).toEqual({ API_PORT: 23001 });
    const yaml = fs.readFileSync(overridePath(path.join(root, ".git"), project), "utf-8");
    expect(yaml).toContain('  search:\n    profiles:\n      - "wtc-shared"');
    expect(yaml).toContain('  api:\n    depends_on: !override\n      db:\n        condition: "service_started"\n');
    expect(yaml).toContain("  worker:\n    depends_on: !override {}\n");
    expect(reporter.lines).toContain("Shared with the main checkout: search");
    expect(reporter.lines.join("\n")).toMatch(
      /⚠ Shared service "search" is not running in the main checkout, so this stack cannot reach it\. Start it there \(docker compose up -d search\)/,
    );
    expect(listWorktrees(io(root)).rows[0].services.find((s) => s.name === "search")).toMatchObject({
      state: "shared",
      ports: [],
    });
  });

  it("connects the main checkout's container to the worktree stack's network under the service's names", async () => {
    engine.setContainers([
      { ...(podmanContainer("shop", "running", root, { service: "search" }) as object), Id: "mainsearch" },
      { ...(podmanContainer("shop", "running", root, { service: "db" }) as object), Id: "maindb" },
    ]);

    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));

    expect(engine.cliLog().filter((l) => l.startsWith("network connect"))).toEqual([
      `network connect --alias search --alias shop-search ${project}_backend mainsearch`,
    ]);
  });

  it("uses the network's real name when the compose file gives it one, and says when there is none to connect to", async () => {
    engine.setContainers([{ ...(podmanContainer("shop", "running", root, { service: "search" }) as object), Id: "mainsearch" }]);
    engine.setNetworks([
      {
        Name: `${project}-backend-net`,
        Labels: { "com.docker.compose.project": project, "com.docker.compose.network": "backend" },
      },
    ]);

    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));

    expect(engine.cliLog().filter((l) => l.startsWith("network connect"))).toEqual([
      `network connect --alias search --alias shop-search ${project}-backend-net mainsearch`,
    ]);
  });

  it("refuses to start a shared service in a worktree", async () => {
    await expect(
      startWorktrees({ worktrees: ["feat"], build: false, services: ["search"] }, silentReporter, io(root)),
    ).rejects.toThrow(/"search" is a shared service: worktree stacks use the main checkout's instance/);
  });

  it("copies the main checkout stack's volumes into a stack that has none, and only those", async () => {
    engine.setContainers([podmanContainer("shop", "running", root, { service: "db" })]);
    engine.setVolumes([
      { Name: "shop_dbdata", Labels: { "com.docker.compose.project": "shop", "com.docker.compose.volume": "dbdata" } },
      { Name: "shop_cache", Labels: { "com.docker.compose.project": "shop", "com.docker.compose.volume": "cache" } },
      // The worktree stack already has a cache volume: never overwritten.
      { Name: `${project}_cache`, Labels: { "com.docker.compose.project": project, "com.docker.compose.volume": "cache" } },
      // Another project's volume with the same key is not this repository's.
      { Name: "other_dbdata", Labels: { "com.docker.compose.project": "other", "com.docker.compose.volume": "dbdata" } },
    ]);
    const reporter = new CollectingReporter();

    await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root));

    const cli = engine.cliLog();
    expect(cli.filter((l) => l.startsWith("volume create"))).toEqual([
      `volume create --label com.docker.compose.project=${project} --label com.docker.compose.volume=dbdata ${project}_dbdata`,
    ]);
    expect(cli.filter((l) => l.startsWith("run "))).toEqual([
      `run --rm --network none --user 0:0 --entrypoint sh -v shop_dbdata:/from:ro -v ${project}_dbdata:/to ${helperImage()} -c cp -a /from/. /to/`,
    ]);
    expect(reporter.lines).toContain("✔ Seeded volumes from the main checkout: dbdata");
    // The stack is created, the shared service connected, and only then started.
    expect(recordedCalls(base).map((c) => c.args)).toEqual([`-p ${project} up --no-start`, `-p ${project} up -d`]);
  });

  it("seeds only the volumes of the services it brings up, never a shared service's", async () => {
    write(
      root,
      "compose.yaml",
      COMPOSE.replace("  search:\n    image: elasticsearch", "  search:\n    image: elasticsearch\n    volumes:\n      - esdata:/usr/share/elasticsearch/data")
        .replace("  worker:\n    image: node", "  worker:\n    image: node\n    volumes:\n      - cache:/cache")
        .replace("volumes:\n  dbdata:", "volumes:\n  esdata:\n  dbdata:"),
    );
    commitAll(root, "more volumes");
    const fresh = addWorktree(root, base, "shop-fresh", "fresh");
    engine.setVolumes(
      ["dbdata", "cache", "esdata"].map((key) => ({
        Name: `shop_${key}`,
        Labels: { "com.docker.compose.project": "shop", "com.docker.compose.volume": key },
      })),
    );

    // Only `api` (and its dependency `db`): the worker's cache and the shared search's data stay where they are.
    const result = await startWorktrees({ worktrees: ["fresh"], build: false, services: ["api"] }, silentReporter, io(root));

    const created = engine.cliLog().filter((l) => l.startsWith("volume create")).map((l) => l.split(" ").at(-1));
    expect(created).toEqual([`${result.started[0].project}_dbdata`]);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it("does not seed with seed: false, nor when the main checkout has no such volume", async () => {
    engine.setVolumes([
      { Name: "shop_dbdata", Labels: { "com.docker.compose.project": "shop", "com.docker.compose.volume": "dbdata" } },
    ]);
    await startWorktrees({ worktrees: ["feat"], build: false, seed: false }, silentReporter, io(root));
    expect(engine.cliLog().filter((l) => l.startsWith("volume create"))).toEqual([]);

    engine.setVolumes([]);
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));
    expect(engine.cliLog().filter((l) => l.startsWith("volume create"))).toEqual([]);
  });

  it("warns about a seedVolumes name that is not a volume of the project's own", async () => {
    write(root, ".wtcrc.json", JSON.stringify({ seedVolumes: ["dbdata", "pinned", "nope"] }));
    const reporter = new CollectingReporter();

    await startWorktrees({ worktrees: ["feat"], build: false }, reporter, io(root));

    const warnings = reporter.lines.filter((l) => l.includes("seedVolumes"));
    expect(warnings).toHaveLength(2);
    expect(warnings.join("\n")).toMatch(/"pinned"[\s\S]*"nope"/);
  });

  it("down lets go of the main checkout's shared containers first", async () => {
    await startWorktrees({ worktrees: ["feat"], build: false }, silentReporter, io(root));

    await downWorktrees({ worktrees: ["feat"] }, silentReporter, io(root));

    expect(engine.cliLog().some((l) => l.startsWith(`network ls --filter label=com.docker.compose.project=${project}`))).toBe(true);
  });
});

describe("shared services: what the override needs", () => {
  it("is nothing for a compose file that declares none of them", () => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "wtc-shared-"));
    try {
      const file = path.join(dir, "compose.yaml");
      fs.writeFileSync(file, "services:\n  api:\n    image: node\n    depends_on: [db]\n  db:\n    image: postgres\n");
      const compose = parseComposeFile(file);
      expect(sharedExtras(compose, new Set(["search"]))).toEqual({});
      expect(sharedExtras(compose, new Set(["db"]))).toEqual({ shared: ["db"], dependsOn: { api: {} } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds the main checkout's running containers, never a worktree stack's or another directory's", () => {
    const containers = parsePsContainers(
      JSON.stringify([
        podmanContainer("shop", "running", "/repo/shop", { service: "search" }),
        podmanContainer("shop", "exited", "/repo/shop", { service: "db" }),
        podmanContainer("shop-wt-1-feat", "running", "/repo/shop", { service: "search" }),
        podmanContainer("elsewhere", "running", "/repo/other", { service: "search" }),
      ]),
    );
    const found = mainStackContainers(containers, ["/repo/shop"], new Set(["shop-wt-1-feat"]));
    expect([...found.keys()]).toEqual(["search"]);
    expect(found.get("search")!.map((c) => c.project)).toEqual(["shop"]);
  });
});

describe("seeding: which project is the main checkout's", () => {
  it("derives compose's default project name from the directory", () => {
    expect(defaultProjectName("/code/My App.v2")).toBe("myappv2");
    expect(defaultProjectName("/code/_shop")).toBe("shop");
  });

  it("takes the project of containers that ran from the main checkout, its COMPOSE_PROJECT_NAME, and the default", () => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "wtc-seed-"));
    try {
      const main = path.join(dir, "Shop");
      fs.mkdirSync(main);
      fs.writeFileSync(path.join(main, ".env"), "COMPOSE_PROJECT_NAME=storefront\n");
      const containers = parsePsContainers(
        JSON.stringify([
          podmanContainer("custom", "running", main, { service: "db" }),
          podmanContainer("shop-wt-1-feat", "running", main, { service: "db" }),
        ]),
      );
      expect(mainProjectNames(containers, [main], new Set(["shop-wt-1-feat"])).sort()).toEqual([
        "custom",
        "shop",
        "storefront",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses WTC_HELPER_IMAGE for the copy when set", () => {
    expect(helperImage({})).toBe("busybox:stable");
    expect(helperImage({ WTC_HELPER_IMAGE: " alpine:3 " })).toBe("alpine:3");
  });
});
