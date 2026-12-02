import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseComposeFile } from "../../src/compose/parse.js";
import {
  composeIsolationWarnings,
  hostPortsInEnvironment,
  sharedHostPaths,
} from "../../src/compose/isolation.js";
import { extractPortMappings } from "../../src/ports/extract.js";
import type { PortMapping } from "../../src/ports/types.js";

function write(dir: string, rel: string, contents: string): string {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, contents);
  return full;
}

describe("compose isolation warnings", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wtc-isolation-")));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true });
  });

  it("flags container_name and fixed-name/external volumes and networks", () => {
    write(
      tmpDir,
      "shared.yml",
      "volumes:\n  cache:\n    external: true\nnetworks:\n  legacy:\n    external:\n      name: old-net\n",
    );
    const file = write(
      tmpDir,
      "compose.yaml",
      [
        "include:",
        "  - ./shared.yml",
        "services:",
        "  db:",
        "    image: postgres",
        "    container_name: my-db",
        "  web:",
        "    image: nginx",
        "volumes:",
        "  data:",
        "  pinned:",
        "    name: pinned-data",
        "networks:",
        "  default:",
        "  proxy:",
        "    name: traefik",
        "",
      ].join("\n"),
    );

    const parsed = parseComposeFile(file);
    expect(parsed.services.find((s) => s.name === "db")?.containerName).toBe("my-db");
    expect(parsed.sharedVolumes.map((v) => v.key).sort()).toEqual(["cache", "pinned"]);
    expect(parsed.sharedNetworks.map((n) => n.key).sort()).toEqual(["legacy", "proxy"]);

    const warnings = composeIsolationWarnings(parsed);
    expect(warnings).toContain(
      'Service "db" sets container_name "my-db" — every worktree stack would use the same name and the second one fails to start. Remove container_name.',
    );
    expect(warnings).toContain(
      'Volume "pinned" has a fixed name/external — it is shared by every worktree stack (not isolated).',
    );
    expect(warnings).toContain(
      'Network "proxy" has a fixed name/external — it is shared by every worktree stack (not isolated).',
    );
    expect(warnings.some((w) => w.includes('"data"') || w.includes('"default"'))).toBe(false);
  });

  it("reports nothing for a project-scoped compose file", () => {
    const file = write(
      tmpDir,
      "compose.yaml",
      [
        "services:",
        "  web:",
        "    image: nginx",
        "    container_name: ${COMPOSE_PROJECT_NAME}-web",
        "volumes:",
        "  data: {}",
        "  named:",
        "    name: ${COMPOSE_PROJECT_NAME}_named",
        "",
      ].join("\n"),
    );
    expect(composeIsolationWarnings(parseComposeFile(file))).toEqual([]);
  });
});

describe("settings a second stack cannot share", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wtc-iso2-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const compose = (lines: string[]) => {
    const file = path.join(dir, "compose.yaml");
    fs.writeFileSync(file, lines.join("\n"));
    return parseComposeFile(file);
  };

  it("warns about a pinned subnet, unless it is dropped at runtime", () => {
    const file = compose([
      "services:",
      "  web:",
      "    image: nginx",
      "    networks: [backend]",
      "networks:",
      "  backend:",
      "    ipam:",
      "      config:",
      "        - subnet: 172.16.0.0/16",
    ]);
    expect(file.pinnedNetworks).toEqual(["backend"]);
    expect(composeIsolationWarnings(file)[0]).toMatch(/Network "backend" pins its subnet/);
    expect(composeIsolationWarnings(file, new Set(), new Set(["backend"]))).toEqual([]);
  });

  it("warns about host networking", () => {
    const file = compose(["services:", "  agent:", "    image: x", "    network_mode: host"]);
    expect(composeIsolationWarnings(file)[0]).toMatch(/Service "agent" uses network_mode: host/);
  });

  it("warns about a host directory outside the repository mounted read-write, not about home, sockets or read-only mounts", () => {
    const file = compose([
      "services:",
      "  db:",
      "    image: postgres",
      "    volumes:",
      "      - /data/pg:/var/lib/postgresql/data",
      "      - ~/.config/gcloud:/root/.config/gcloud",
      "      - /var/run/docker.sock:/var/run/docker.sock",
      "      - /etc/ssl/certs:/certs:ro",
      "      - ./init:/docker-entrypoint-initdb.d",
      "      - pgdata:/backup",
      "volumes:",
      "  pgdata:",
    ]);
    expect(sharedHostPaths(file, dir)).toEqual([
      'Service "db" mounts the host path /data/pg read-write — every worktree stack mounts the same one, so what they write there is shared (not isolated).',
    ]);
  });

  it("flags a published host port written into a service's environment", () => {
    const file = compose([
      "services:",
      "  kafka:",
      "    image: kafka",
      "    ports:",
      '      - "9092:9092"',
      "    environment:",
      "      - KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://127.0.0.1:9092,INTERNAL://kafka:9094",
      "      - SELF_CHECK=http://localhost:9092/health",
      "      - LISTEN=http://0.0.0.0:9092",
      "  api:",
      "    image: api",
      "    ports:",
      '      - "${API_PORT:-3000}:3000"',
      "    environment:",
      "      PUBLIC_URL: http://127.0.0.1:${API_PORT:-3000}",
      // A fixed endpoint stays fixed, whatever else the value names.
      "      ENDPOINTS: public=http://127.0.0.1:3000,internal=http://api:${API_PORT:-3000}",
    ]);
    const warnings = hostPortsInEnvironment(file, extractPortMappings(file.services));
    expect(warnings).toEqual([
      'Service "kafka": KAFKA_ADVERTISED_LISTENERS names 127.0.0.1:9092, the port "kafka" publishes in the main checkout (in a worktree: ${WTC_KAFKA_PORT}).',
      'Service "api": ENDPOINTS names 127.0.0.1:3000, the port "api" publishes in the main checkout (in a worktree: ${API_PORT}).',
    ]);
  });
});
