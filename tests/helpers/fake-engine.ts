import fs from "node:fs";
import path from "node:path";
import { resetEngineCache } from "../../src/compose/engine.js";
import { resetRemapProbeCache } from "../../src/compose/override.js";

/**
 * A fake `podman` on PATH: `ps -a --format json` prints the JSON array
 * stored in `<dir>/ps.json` (other `ps` forms print nothing), `compose …`
 * appends its argv to `<dir>/compose.log` (and fails while
 * `<dir>/compose.fail` exists), `network`/`volume ls` print `[]`,
 * `info`/`version` succeed; a CLI call matching a `failCli` pattern fails,
 * `ps -q` prints the `setWriters` ids, `network inspect` the
 * `setNetworkMembers` ids. Lets list/doctor/clean run without a container
 * engine — and guarantees tests never touch a real one. A compose hook
 * (`setComposeHook`) runs inside each compose call, after it is logged.
 */
export function installFakeEngine(dir: string): {
  setContainers: (containers: unknown[]) => void;
  /** What `volume ls --format json` prints. */
  setVolumes: (volumes: unknown[]) => void;
  /** What `network ls --format json` prints. */
  setNetworks: (networks: unknown[]) => void;
  composeLog: () => string[];
  /** Every other call to the container CLI that changes or inspects something (`network connect`, `volume create`, `run`…). */
  cliLog: () => string[];
  /** Make every compose call fail (true) or succeed again (false). */
  failCompose: (fail: boolean) => void;
  /** Make every other CLI call whose arguments match one of these patterns fail (none: all succeed again). */
  failCli: (patterns: string[]) => void;
  /** Ids `ps -q` prints: the running containers that mount a volume. */
  setWriters: (ids: string[]) => void;
  /** Ids `network inspect` prints: the containers attached to a network. */
  setNetworkMembers: (ids: string[]) => void;
  /**
   * CommonJS module source exporting `(args: string[]) => void`, run inside
   * every compose call (args after `compose`); `null` removes it.
   */
  setComposeHook: (source: string | null) => void;
  restore: () => void;
} {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const script = path.join(bin, "podman");
  fs.writeFileSync(
    script,
    `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
if (args[0] !== "compose" && args[0] !== "info" && args[0] !== "version" && !(args[0] === "ps" && args.includes("json"))) {
  fs.appendFileSync(path.join(dir, "cli.log"), args.join(" ") + "\\n");
}
const failing = path.join(dir, "cli-fail.json");
if (args[0] !== "compose" && fs.existsSync(failing)) {
  if (JSON.parse(fs.readFileSync(failing, "utf-8")).some((p) => new RegExp(p).test(args.join(" ")))) {
    console.error("Error: fake failure of " + args[0]);
    process.exit(1);
  }
}
const text = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf-8") : "");
if (args[0] === "ps") {
  if (args.includes("-q")) { process.stdout.write(text("writers.txt")); process.exit(0); }
  if (args.includes("--format") && !args.includes("json")) process.exit(0);
  const file = path.join(dir, "ps.json");
  process.stdout.write(fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "[]");
} else if (args[0] === "volume" && args[1] === "ls") {
  const file = path.join(dir, "volumes.json");
  process.stdout.write(fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "[]");
} else if (args[0] === "compose") {
  if (args[1] === "version") { console.log("podman-compose version 1.0.0-fake"); process.exit(0); }
  fs.appendFileSync(path.join(dir, "compose.log"), args.slice(1).join(" ") + "\\n");
  const hook = path.join(dir, "compose-hook.cjs");
  if (fs.existsSync(hook)) require(hook)(args.slice(1));
  if (fs.existsSync(path.join(dir, "compose.fail"))) {
    console.error("Error: fake compose failure");
    process.exit(1);
  }
} else if (args[0] === "network" && args[1] === "ls") {
  const file = path.join(dir, "networks.json");
  const listed = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "[]";
  process.stdout.write(args.includes("json") ? listed : JSON.parse(listed).map((n) => n.Name).join("\\n"));
} else if (args[0] === "network" && args[1] === "inspect") {
  process.stdout.write(text("network-members.txt"));
} else if (args[0] === "info" || args[0] === "version") {
  console.log("fake");
}
`,
  );
  fs.chmodSync(script, 0o755);

  const saved = { PATH: process.env.PATH, CMD: process.env.WTC_COMPOSE_COMMAND };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.WTC_COMPOSE_COMMAND = "podman compose";
  resetEngineCache();
  // Every test probes its fake engine afresh (no answer cached by another test).
  resetRemapProbeCache();

  return {
    setContainers: (containers) =>
      fs.writeFileSync(path.join(dir, "ps.json"), JSON.stringify(containers)),
    setVolumes: (volumes) => fs.writeFileSync(path.join(dir, "volumes.json"), JSON.stringify(volumes)),
    setNetworks: (networks) => fs.writeFileSync(path.join(dir, "networks.json"), JSON.stringify(networks)),
    cliLog: () => {
      const file = path.join(dir, "cli.log");
      return fs.existsSync(file) ? fs.readFileSync(file, "utf-8").trim().split("\n").filter(Boolean) : [];
    },
    // The remap engine probe (`-p wtc-remap-probe config`) is setup, not an operation.
    composeLog: () => {
      const file = path.join(dir, "compose.log");
      return fs.existsSync(file)
        ? fs.readFileSync(file, "utf-8").trim().split("\n").filter((l) => !l.includes("wtc-remap-probe"))
        : [];
    },
    failCompose: (fail) => {
      const file = path.join(dir, "compose.fail");
      if (fail) fs.writeFileSync(file, "");
      else fs.rmSync(file, { force: true });
    },
    failCli: (patterns) => {
      const file = path.join(dir, "cli-fail.json");
      if (patterns.length === 0) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, JSON.stringify(patterns));
    },
    setWriters: (ids) => fs.writeFileSync(path.join(dir, "writers.txt"), ids.join("\n")),
    setNetworkMembers: (ids) => fs.writeFileSync(path.join(dir, "network-members.txt"), ids.join("\n")),
    setComposeHook: (source) => {
      const file = path.join(dir, "compose-hook.cjs");
      if (source === null) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, source);
    },
    restore: () => {
      process.env.PATH = saved.PATH;
      if (saved.CMD === undefined) delete process.env.WTC_COMPOSE_COMMAND;
      else process.env.WTC_COMPOSE_COMMAND = saved.CMD;
      resetEngineCache();
      resetRemapProbeCache();
    },
  };
}

export function podmanContainer(
  project: string,
  state: string,
  workingDir?: string,
  extra: { service?: string; status?: string; ports?: number[]; exitCode?: number } = {},
): unknown {
  const service = extra.service ?? "svc";
  return {
    Id: Math.random().toString(16).slice(2),
    Names: [`${project}_${service}_1`],
    State: state,
    ...(extra.status ? { Status: extra.status } : {}),
    ...(extra.exitCode !== undefined ? { ExitCode: extra.exitCode } : {}),
    ...(extra.ports ? { Ports: extra.ports.map((p) => ({ host_port: p, container_port: 80, range: 1, protocol: "tcp" })) } : {}),
    Labels: {
      "io.podman.compose.project": project,
      "com.docker.compose.project": project,
      ...(extra.service ? { "com.docker.compose.service": extra.service } : {}),
      ...(workingDir ? { "com.docker.compose.project.working_dir": workingDir } : {}),
    },
  };
}

/**
 * Compose hook for the fake engine: answers the remap probe like an engine
 * that applies `!override` / `!reset`, and appends every other compose call
 * to `<base>/calls.log` with the COMPOSE_FILE it ran with.
 */
export function remapHook(base: string): string {
  return `
const fs = require("fs");
module.exports = (args) => {
  if (args.includes("config")) {
    process.stdout.write('services:\\n  probe:\\n    image: x\\n    ports:\\n    - "2:1"\\n');
    return;
  }
  fs.appendFileSync(${JSON.stringify(path.join(base, "calls.log"))},
    JSON.stringify({
      args: args.join(" "),
      composeFile: process.env.COMPOSE_FILE || null,
      env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /_PORT$|^PORT$|^COMPOSE_PROJECT_NAME$/.test(k))),
    }) + "\\n");
};
`;
}

/** The compose calls `remapHook` recorded. */
export function recordedCalls(base: string): { args: string; composeFile: string | null; env: Record<string, string> }[] {
  const file = path.join(base, "calls.log");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
