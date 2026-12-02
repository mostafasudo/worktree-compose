import {
  buildOverrideEntries,
  isLocalEnvFileName,
  rewriteHostPorts,
  unresolvedPortVariables,
} from "../../src/sync/env.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncEnvFiles } from "../../src/sync/envsync.js";
import type { PortAllocation } from "../../src/ports/types.js";

const allocations: PortAllocation[] = [
  { serviceName: "web", envVar: null, port: 28081, containerPort: 80, defaultPort: 8080, variable: "WTC_WEB_PORT" },
  { serviceName: "db", envVar: "DB_PORT", port: 25433, containerPort: 5432, defaultPort: 5432, variable: "DB_PORT" },
];

describe("rewriteHostPorts", () => {
  it("points a local host name with a main-checkout port at the worktree's port", () => {
    const input = [
      "# DATABASE_URL=postgres://localhost:5432/old (a comment stays as it is)",
      "DATABASE_URL=postgres://app:pw@localhost:5432/app",
      "export BASE_URL=http://127.0.0.1:8080/",
      'WEBHOOK="https://app.localhost:8080/hook"',
      "IPV6=http://[::1]:8080",
      "FROM_CONTAINER=http://host.docker.internal:5432",
      "BIND=0.0.0.0:8080",
      "",
    ].join("\n");

    const { content, changed } = rewriteHostPorts(input, allocations);

    expect(content.split("\n")).toEqual([
      "# DATABASE_URL=postgres://localhost:5432/old (a comment stays as it is)",
      "DATABASE_URL=postgres://app:pw@localhost:25433/app",
      "export BASE_URL=http://127.0.0.1:28081/",
      'WEBHOOK="https://app.localhost:28081/hook"',
      "IPV6=http://[::1]:28081",
      "FROM_CONTAINER=http://host.docker.internal:25433",
      "BIND=0.0.0.0:28081",
      "",
    ]);
    expect(Object.keys(changed)).toEqual(["DATABASE_URL", "BASE_URL", "WEBHOOK", "IPV6", "FROM_CONTAINER", "BIND"]);
    expect(changed.DATABASE_URL).toBe("postgres://app:pw@localhost:25433/app");
  });

  it("leaves other hosts, other ports, and longer numbers alone", () => {
    const input = [
      "IN_NETWORK=postgres://db:5432/app",
      "REMOTE=https://api.example.com:8080",
      "OTHER_PORT=http://localhost:9999",
      "LONGER=http://localhost:80801",
      "NOT_LOCALHOST=http://mylocalhost:8080",
      "PLAIN_PORT=5432",
    ].join("\n");

    expect(rewriteHostPorts(input, allocations)).toEqual({ content: input, changed: {} });
  });

  it("also corrects a port the stack held before it had to move", () => {
    const { content } = rewriteHostPorts("URL=http://localhost:25433\n", [{ ...allocations[1], port: 25435 }], new Map([[25433, 25435]]));
    expect(content).toBe("URL=http://localhost:25435\n");
  });

  it("does nothing when no port differs from the main checkout's", () => {
    const same = [{ ...allocations[0], port: 8080 }];
    expect(rewriteHostPorts("A=http://localhost:8080\n", same).changed).toEqual({});
  });
});

describe("env file names", () => {
  it("knows local env files from their templates", () => {
    for (const name of [".env", ".env.local", ".env.development", ".env.test.local"]) {
      expect(isLocalEnvFileName(name)).toBe(true);
    }
    for (const name of [".env.example", ".env.local.example", ".env.sample", ".env.template", ".envrc", "env", "prod.env"]) {
      expect(isLocalEnvFileName(name)).toBe(false);
    }
  });
});

describe("override variables", () => {
  it("writes a hardcoded port under its generated name and lets overrides use it", () => {
    const warnings: string[] = [];
    const entries = buildOverrideEntries(
      allocations,
      { APP_URL: "http://localhost:${WTC_WEB_PORT}", DB: "localhost:${DB_PORT}", QUEUE: "${COMPOSE_PROJECT_NAME}-jobs" },
      { projectName: "app-wt-1-x", warnings },
    );
    expect(entries).toEqual({
      WTC_WEB_PORT: "28081",
      DB_PORT: "25433",
      APP_URL: "http://localhost:28081",
      DB: "localhost:25433",
      QUEUE: "app-wt-1-x-jobs",
    });
    expect(warnings).toEqual([]);
  });

  it("writes extra entries first, so ports and overrides win on a clash", () => {
    const entries = buildOverrideEntries(allocations, { BASE_URL: "explicit" }, {
      extraEntries: { BASE_URL: "rewritten", DB_PORT: "stale", OTHER: "kept" },
    });
    expect(entries).toMatchObject({ BASE_URL: "explicit", DB_PORT: "25433", OTHER: "kept" });
  });

  it("spots a port variable that names nothing, and leaves the app's own placeholders alone", () => {
    expect(unresolvedPortVariables("http://localhost:${WEB_PORT}/${PATH_PREFIX}")).toEqual(["WEB_PORT"]);
    expect(unresolvedPortVariables("${WTC_NOPE_PORT} ${PORT} ${HOME}")).toEqual(["WTC_NOPE_PORT", "PORT"]);
    expect(unresolvedPortVariables("no placeholders")).toEqual([]);
  });
});

describe("env files when git cannot be asked", () => {
  it("writes nothing rather than guess which files the branch tracks", () => {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wtc-envsync-")));
    try {
      // Neither directory is a git checkout: `git ls-files` fails in the worktree.
      const repoRoot = path.join(base, "main");
      const wtPath = path.join(base, "wt");
      fs.mkdirSync(repoRoot);
      fs.mkdirSync(wtPath);
      fs.writeFileSync(path.join(repoRoot, ".env"), "A=1\n");
      fs.writeFileSync(path.join(wtPath, ".env"), "A=mine\n");

      expect(() =>
        syncEnvFiles({
          repoRoot,
          wtPath,
          commonDir: path.join(repoRoot, ".git"),
          targets: [{ dir: "", label: "root", envFileName: ".env" }],
          allocations,
          rewritePorts: true,
        }),
      ).toThrow(/Could not ask git which env files .* tracks/);
      expect(fs.readFileSync(path.join(wtPath, ".env"), "utf-8")).toBe("A=mine\n");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
