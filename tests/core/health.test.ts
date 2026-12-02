import {
  describeService,
  readiness,
  serviceVerdict,
  stackServices,
  waitForStack,
} from "../../src/core/health.js";
import { parseHostPorts, parsePsContainers } from "../../src/compose/status.js";
import { engineFromArgv } from "../../src/compose/engine.js";
import type { PsContainer } from "../../src/compose/status.js";

function container(service: string, state: string, extra: Partial<PsContainer> = {}): PsContainer {
  return {
    id: `${service}-1`,
    name: `app_${service}_1`,
    project: "app",
    workingDir: "/repo",
    state,
    running: state === "running",
    oneoff: false,
    service,
    health: null,
    exitCode: null,
    hostPorts: [],
    ...extra,
  };
}

describe("what the engine reports about a container", () => {
  it("reads service, health, exit code and host ports from docker's listing", () => {
    const line = (o: object) => JSON.stringify(o);
    const output = [
      line({ ID: "a", Names: "app-web-1", State: "running", Status: "Up 2 minutes (healthy)", Ports: "0.0.0.0:28081->80/tcp, [::]:28081->80/tcp, 9000/tcp", Labels: "com.docker.compose.project=app,com.docker.compose.service=web" }),
      line({ ID: "b", Names: "app-api-1", State: "running", Status: "Up 2 seconds (health: starting)", Ports: "", Labels: "com.docker.compose.project=app,com.docker.compose.service=api" }),
      line({ ID: "c", Names: "app-seed-1", State: "exited", Status: "Exited (3) 4 seconds ago", Ports: "", Labels: "com.docker.compose.project=app,com.docker.compose.service=seed" }),
    ].join("\n");

    const [web, api, seed] = parsePsContainers(output);

    expect(web).toMatchObject({ service: "web", health: "healthy", exitCode: null, hostPorts: [28081] });
    expect(api).toMatchObject({ service: "api", health: "starting" });
    expect(seed).toMatchObject({ service: "seed", health: null, exitCode: 3, hostPorts: [] });
  });

  it("reads host ports from docker's text and podman's list, ranges included", () => {
    expect(parseHostPorts("0.0.0.0:8000-8002->8000-8002/tcp, 127.0.0.1:5432->5432/tcp")).toEqual([8000, 8001, 8002, 5432]);
    expect(parseHostPorts([{ host_port: 9000, container_port: 80, range: 2 }, { container_port: 81 }])).toEqual([9000, 9001]);
    expect(parseHostPorts(undefined)).toEqual([]);
  });
});

describe("readiness", () => {
  it("judges each service state", () => {
    const verdict = (state: string, extra: Partial<PsContainer> = {}) =>
      serviceVerdict(stackServices([container("s", state, extra)], "app")[0]);
    expect(verdict("running")).toBe("ready");
    expect(verdict("running", { health: "healthy" })).toBe("ready");
    expect(verdict("running", { health: "starting" })).toBe("pending");
    expect(verdict("running", { health: "unhealthy" })).toBe("failed");
    // A migration that finished is done; one that failed is a failure.
    expect(verdict("exited", { exitCode: 0 })).toBe("ready");
    expect(verdict("exited", { exitCode: 1 })).toBe("failed");
    expect(verdict("created")).toBe("pending");
    expect(verdict("restarting")).toBe("pending");
    expect(verdict("dead")).toBe("failed");
  });

  it("describes a scaled service by its least settled container, and ignores other projects and one-offs", () => {
    const services = stackServices(
      [
        container("web", "running", { health: "healthy", hostPorts: [28081] }),
        container("web", "exited", { id: "web-2", exitCode: 1 }),
        container("job", "running", { oneoff: true }),
        container("db", "running", { project: "other" }),
      ],
      "app",
    );
    expect(services).toEqual([{ service: "web", state: "exited", health: "healthy", exitCode: 1, ports: [28081] }]);
    expect(describeService(services[0])).toBe("web: exited (1)");
    expect(describeService({ service: "api", state: "running", health: "starting", exitCode: null, ports: [] })).toBe("api: starting");
    expect(describeService({ service: "api", state: "created", health: null, exitCode: null, ports: [] })).toBe("api: created");
  });

  it("is ready with nothing to wait for, and not with a pending or failed service", () => {
    expect(readiness([]).ready).toBe(true);
    const state = readiness(stackServices([container("a", "running"), container("b", "created"), container("c", "dead")], "app"));
    expect(state.ready).toBe(false);
    expect(state.pending.map((s) => s.service)).toEqual(["b"]);
    expect(state.failed.map((s) => s.service)).toEqual(["c"]);
  });
});

describe("waitForStack", () => {
  const engine = engineFromArgv(["docker", "compose"]);

  it("returns as soon as everything is ready, reporting what it waits for", async () => {
    const steps: PsContainer[][] = [
      [container("web", "running", { health: "starting" }), container("db", "created")],
      [container("web", "running", { health: "starting" }), container("db", "running")],
      [container("web", "running", { health: "healthy" }), container("db", "running")],
    ];
    const progress: string[] = [];
    let call = 0;

    const result = await waitForStack(engine, "app", {
      timeoutMs: 5_000,
      pollMs: 1,
      list: () => steps[Math.min(call++, steps.length - 1)],
      onProgress: (m) => progress.push(m),
    });

    expect(result).toMatchObject({ ready: true, timedOut: false });
    expect(progress).toEqual(["Waiting for db: created, web: starting", "Waiting for web: starting"]);
  });

  it("stops at the first failure instead of waiting for the timeout", async () => {
    const result = await waitForStack(engine, "app", {
      timeoutMs: 60_000,
      pollMs: 1,
      list: () => [container("web", "running", { health: "starting" }), container("api", "exited", { exitCode: 2 })],
    });
    expect(result.ready).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(result.failed.map(describeService)).toEqual(["api: exited (2)"]);
  });

  it("gives up when the time is over, naming what is still starting", async () => {
    const result = await waitForStack(engine, "app", {
      timeoutMs: 20,
      pollMs: 5,
      list: () => [container("web", "running", { health: "starting" })],
    });
    expect(result).toMatchObject({ ready: false, timedOut: true });
    expect(result.pending.map(describeService)).toEqual(["web: starting"]);
  });

  it("asks again when the engine does not answer once", async () => {
    let call = 0;
    const result = await waitForStack(engine, "app", {
      timeoutMs: 5_000,
      pollMs: 1,
      list: () => {
        if (call++ === 0) throw new Error("ps timed out");
        return [container("web", "running")];
      },
    });
    expect(result.ready).toBe(true);
  });

  it("stops when the request is cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      waitForStack(engine, "app", { timeoutMs: 1_000, signal: controller.signal, list: () => [] }),
    ).rejects.toThrow("Cancelled.");
  });
});
