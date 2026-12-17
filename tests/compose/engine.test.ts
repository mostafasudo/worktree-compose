import {
  composeArgs,
  daemonCheckArgs,
  daemonHint,
  engineFromArgv,
  NO_ENGINE_MESSAGE,
  resolveEngine,
} from "../../src/compose/engine.js";

describe("resolveEngine", () => {
  const none = () => false;

  it("prefers WTC_COMPOSE_COMMAND", () => {
    const engine = resolveEngine(
      { composeCommand: "docker compose" },
      { WTC_COMPOSE_COMMAND: "  podman   compose " },
      none,
    );
    expect(engine).toEqual({
      compose: ["podman", "compose"],
      cli: "podman",
      cliArgv: ["podman"],
      label: "podman compose",
    });
  });

  it("uses config composeCommand to choose a known tool (string or array)", () => {
    expect(resolveEngine({ composeCommand: "docker-compose" }, {}, none)).toMatchObject({
      compose: ["docker-compose"],
      cli: "docker",
      cliArgv: ["docker"],
    });
    expect(resolveEngine({ composeCommand: ["podman", "compose"] }, {}, none)).toMatchObject({
      compose: ["podman", "compose"],
      cli: "podman",
    });
    expect(resolveEngine({ composeCommand: "podman-compose" }, {}, none)).toMatchObject({ cli: "podman" });
  });

  it("refuses an arbitrary command from repository config", () => {
    for (const composeCommand of [
      ["touch", "/tmp/pwned"],
      "/opt/bin/podman-compose --podman-run-args=--quiet",
      ["docker", "--config", "./plugins", "compose"],
      "docker compose --file evil.yml",
    ]) {
      expect(() => resolveEngine({ composeCommand }, {}, none)).toThrow(
        /is not a known compose tool.*set WTC_COMPOSE_COMMAND/,
      );
    }
  });

  it("accepts any command from the WTC_COMPOSE_COMMAND environment variable", () => {
    expect(
      resolveEngine({}, { WTC_COMPOSE_COMMAND: "/opt/bin/podman-compose --podman-run-args=--quiet" }, none),
    ).toMatchObject({ compose: ["/opt/bin/podman-compose", "--podman-run-args=--quiet"], cli: "podman" });
  });

  it("rejects an empty composeCommand", () => {
    expect(() => resolveEngine({ composeCommand: "  " }, {}, none)).toThrow(/Invalid "composeCommand"/);
    expect(() => resolveEngine({ composeCommand: [] }, {}, none)).toThrow(/Invalid "composeCommand"/);
  });

  it("auto-detects in order: docker compose, podman compose, docker-compose, podman-compose", () => {
    const tried: string[] = [];
    const only = (wanted: string) => (argv: string[]) => {
      tried.push(argv.join(" "));
      return argv.join(" ") === wanted;
    };

    expect(resolveEngine({}, {}, only("docker-compose")).label).toBe("docker-compose");
    // Every candidate is checked: whether several are installed decides daemon probing.
    expect(tried).toEqual(["docker compose", "podman compose", "docker-compose", "podman-compose"]);

    expect(resolveEngine({}, {}, only("podman-compose"))).toMatchObject({ cli: "podman" });
    expect(resolveEngine({}, {}, () => true).label).toBe("docker compose");
  });

  it("prefers an installed engine whose daemon answers", () => {
    const installed = () => true;
    const podmanUp = (cliArgv: string[]) => cliArgv[0] === "podman";
    expect(resolveEngine({}, {}, installed, podmanUp).label).toBe("podman compose");
  });

  it("falls back to the first installed engine when no daemon answers", () => {
    expect(resolveEngine({}, {}, () => true, () => false).label).toBe("docker compose");
  });

  it("probes daemons only when more than one engine is installed, each daemon once", () => {
    const asked: string[] = [];
    const daemon = (cliArgv: string[]) => {
      asked.push(cliArgv.join(" "));
      return false;
    };
    // One installed engine: taken as is, no daemon call.
    const only = (argv: string[]) => argv.join(" ") === "docker compose";
    expect(resolveEngine({}, {}, only, daemon).label).toBe("docker compose");
    expect(asked).toEqual([]);

    // docker compose + docker-compose + podman-compose: the docker daemon is asked once.
    const three = (argv: string[]) => argv.join(" ") !== "podman compose";
    expect(resolveEngine({}, {}, three, daemon).label).toBe("docker compose");
    expect(asked).toEqual(["docker", "podman"]);
  });

  it("checks a daemon with `<cliArgv> info` (version answers without a daemon)", () => {
    expect(daemonCheckArgs(engineFromArgv(["docker", "--context", "colima", "compose"]))).toEqual([
      "docker",
      ["--context", "colima", "info"],
    ]);
    expect(daemonCheckArgs(engineFromArgv(["podman-compose"]))).toEqual(["podman", ["info"]]);
  });

  it("explains how to fix a missing engine", () => {
    expect(() => resolveEngine({}, {}, none)).toThrow(NO_ENGINE_MESSAGE);
  });
});

describe("engineFromArgv", () => {
  it("keeps global flags before `compose` for container-CLI calls", () => {
    expect(engineFromArgv(["docker", "--context", "colima", "compose"]).cliArgv).toEqual([
      "docker",
      "--context",
      "colima",
    ]);
    expect(engineFromArgv(["/usr/local/bin/podman", "--remote", "compose"])).toMatchObject({
      cli: "podman",
      cliArgv: ["/usr/local/bin/podman", "--remote"],
    });
    expect(engineFromArgv(["docker-compose"]).cliArgv).toEqual(["docker"]);
    expect(engineFromArgv(["podman-compose"]).cliArgv).toEqual(["podman"]);
  });
});

describe("composeArgs", () => {
  it("puts -p <project> after the compose prefix", () => {
    const docker = engineFromArgv(["docker", "compose"]);
    expect(composeArgs(docker, "p1", "up", "-d")).toEqual(["compose", "-p", "p1", "up", "-d"]);
    expect(composeArgs(engineFromArgv(["podman-compose"]), "p1", "down")).toEqual(["-p", "p1", "down"]);
  });
});

describe("daemonHint", () => {
  const other = ', or set WTC_COMPOSE_COMMAND to use another engine (e.g. "podman compose").';
  const at = (context: string, host: string | null = null) => ({ context, host, missing: false });
  const hint = (endpoint: Parameters<typeof daemonHint>[1]) => daemonHint("docker", endpoint).replace(other, "");

  it("names what to start by each engine's own docker context", () => {
    const desktop = "Start Docker Desktop (or the docker service)";
    const kiri = "Start Kiri (open it, or run 'kiri start')";
    expect(daemonHint("podman", null)).toBe(`Start it with 'podman machine start'${other}`);
    expect(hint(null)).toBe(desktop);
    expect(hint(at("default", "unix:///var/run/docker.sock"))).toBe(desktop);
    expect(hint(at("default", "npipe:////./pipe/docker_engine"))).toBe(desktop);
    // The addresses the engines give their contexts.
    expect(hint(at("desktop-linux", "unix:///Users/me/.docker/run/docker.sock"))).toBe(desktop); // macOS
    expect(hint(at("desktop-linux", "unix:///home/me/.docker/desktop/docker.sock"))).toBe(desktop); // Linux
    expect(hint(at("desktop-linux", "npipe:////./pipe/dockerDesktopLinuxEngine"))).toBe(desktop); // Windows
    expect(hint(at("desktop-windows", "npipe:////./pipe/dockerDesktopWindowsEngine"))).toBe(desktop);
    expect(hint(at("kiri", "unix:///Users/me/.kiri/run/docker.sock"))).toBe(kiri); // macOS
    expect(hint(at("kiri", "unix:///run/kiri/docker.sock"))).toBe("Start Kiri (open it, or run 'sudo kiri host-access $USER')"); // Linux
    expect(hint(at("kiri", "unix:///mnt/wsl/kiri/sockets/Ubuntu/docker.sock"))).toBe(
      "Start Kiri on Windows (open it, or run 'kiri start' there)",
    ); // WSL
    expect(hint(at("kiri", "npipe:////./pipe/kiri"))).toBe(kiri); // Windows
    expect(hint(at("orbstack", "unix:///Users/me/.orbstack/run/docker.sock"))).toBe("Start OrbStack (open it, or run 'orb start')");
    expect(hint(at("colima", "unix:///Users/me/.colima/default/docker.sock"))).toBe("Start Colima ('colima start')");
    expect(hint(at("colima-work", "unix:///Users/me/.colima/work/docker.sock"))).toBe("Start Colima ('colima start work')");
    expect(hint(at("rancher-desktop", "unix:///Users/me/.rd/docker.sock"))).toBe("Start Rancher Desktop");
    expect(hint(at("work-vm", "ssh://me@vm"))).toBe("Start the engine behind docker context 'work-vm'");
    // A context without an address (Kubernetes only) is named by its name.
    expect(hint(at("desktop-linux"))).toBe(desktop);
    expect(hint(at("colima-work"))).toBe("Start Colima ('colima start work')");
  });

  it("names it by the socket when DOCKER_HOST or -H bypass the contexts", () => {
    // `docker context show` says `default` whatever DOCKER_HOST or -H point at.
    expect(hint(at("default", "unix:///Users/me/.colima/work/docker.sock"))).toBe("Start Colima ('colima start work')");
    expect(hint(at("default", "unix:///Users/me/.kiri/run/docker.sock"))).toBe("Start Kiri (open it, or run 'kiri start')");
    expect(hint(at("default", "unix:///Users/me/.orbstack/run/docker.sock"))).toBe("Start OrbStack (open it, or run 'orb start')");
    expect(hint(at("default", "unix:///Users/me/.docker/run/docker.sock"))).toBe("Start Docker Desktop (or the docker service)");
    expect(hint(at("default", "npipe:////./pipe/dockerDesktopLinuxEngine"))).toBe("Start Docker Desktop (or the docker service)");
    // Windows pipes written with backslashes, and in other cases.
    expect(hint(at("default", "npipe://\\\\.\\pipe\\docker_engine"))).toBe("Start Docker Desktop (or the docker service)");
    expect(hint(at("default", "npipe://\\\\.\\pipe\\dockerDesktopLinuxEngine"))).toBe("Start Docker Desktop (or the docker service)");
    expect(hint(at("default", "npipe:////./pipe/DockerDesktopWindowsEngine"))).toBe("Start Docker Desktop (or the docker service)");
    expect(hint(at("default", "unix:///home/me/.config/colima/default/docker.sock"))).toBe("Start Colima ('colima start')");
    // The default profile's socket from before profiles had folders, which Colima still serves.
    expect(hint(at("default", "unix:///Users/me/.colima/docker.sock"))).toBe("Start Colima ('colima start')");
    expect(hint(at("colima", "unix:///Users/me/.colima/docker.sock"))).toBe("Start Colima ('colima start')");
    // Each engine's address on its own, under `default`, so no context name can stand in for it.
    expect(hint(at("default", "unix:///run/kiri/docker.sock"))).toBe("Start Kiri (open it, or run 'sudo kiri host-access $USER')");
    expect(hint(at("default", "unix:///mnt/wsl/kiri/sockets/Ubuntu/docker.sock"))).toMatch(/^Start Kiri on Windows/);
    expect(hint(at("default", "npipe:////./pipe/kiri"))).toBe("Start Kiri (open it, or run 'kiri start')");
    expect(hint(at("default", "npipe://./pipe/kiri"))).toBe("Start Kiri (open it, or run 'kiri start')");
    expect(hint(at("default", "unix:///home/me/.docker/desktop/docker.sock"))).toBe("Start Docker Desktop (or the docker service)");
    expect(hint(at("default", "unix:///Users/me/.rd/docker.sock"))).toBe("Start Rancher Desktop");
    expect(hint(at("default", "unix:///run/user/1000/docker.sock"))).toBe("Start the engine at unix:///run/user/1000/docker.sock");
    expect(hint(at("default", "unix:///run/user/1000/podman/podman.sock"))).toMatch(/^Start Podman/);
    expect(hint(at("default", "tcp://10.1.2.3:2375"))).toBe("Start the engine at tcp://10.1.2.3:2375");
  });

  it("goes by the address when the context's name says otherwise", () => {
    // The address is the daemon that did not answer; a name is only a name.
    expect(hint(at("colima-work", "unix:///Users/me/.colima/default/docker.sock"))).toBe("Start Colima ('colima start')");
    expect(hint(at("orbstack", "unix:///Users/me/.docker/run/docker.sock"))).toBe("Start Docker Desktop (or the docker service)");
    expect(hint(at("desktop-linux", "unix:///Users/me/.kiri/run/docker.sock"))).toBe("Start Kiri (open it, or run 'kiri start')");
    // A local socket no engine is known by: the name (COLIMA_HOME moves Colima's sockets, Kiri takes custom pipes).
    expect(hint(at("colima", "unix:///Users/me/vms/default/docker.sock"))).toBe("Start Colima ('colima start')");
    expect(hint(at("colima-work", "unix:///Users/me/vms/work/docker.sock"))).toBe("Start Colima ('colima start work')");
    expect(hint(at("kiri", "npipe:////./pipe/kiri-2"))).toBe("Start Kiri (open it, or run 'kiri start')");
    expect(hint(at("kiri", "UNIX:///var/run/docker.sock"))).toBe("Start Kiri (open it, or run 'kiri start')");
    // ...unless the socket's folder says another Colima profile: then no profile is named.
    expect(hint(at("colima-work", "unix:///Users/me/vms/default/docker.sock"))).toBe(
      "Start the Colima profile behind this socket ('colima list' shows them)",
    );
    // A remote address: no local engine's start command, whatever its host or the context is called.
    expect(hint(at("default", "tcp://podman-build:2375"))).toBe("Start the engine at tcp://podman-build:2375");
    expect(hint(at("default", "ssh://me@kiri-box/run/kiri/docker.sock"))).toBe("Start the engine at ssh://me@kiri-box/run/kiri/docker.sock");
    expect(hint(at("work", "tcp://colima-box/.colima/default/docker.sock"))).toBe("Start the engine behind docker context 'work'");
    expect(hint(at("colima-work", "tcp://build-box:2376"))).toBe("Start the engine behind docker context 'colima-work'");
    expect(hint(at("orbstack", "ssh://me@vm"))).toBe("Start the engine behind docker context 'orbstack'");
  });

  it("says when the named context does not exist, or the CLI cannot use the endpoint", () => {
    expect(daemonHint("docker", { context: "typo", host: null, missing: true })).toBe(
      "Docker context 'typo' does not exist: pick one 'docker context ls' lists, with 'docker context use', DOCKER_CONTEXT, or --context in WTC_COMPOSE_COMMAND.",
    );
    expect(
      daemonHint("docker", { context: "default", host: null, missing: false, problem: "invalid bind address format: http://x" }),
    ).toBe(
      "The docker CLI cannot use this endpoint: fix DOCKER_HOST, DOCKER_TLS_VERIFY and DOCKER_CERT_PATH, -H in WTC_COMPOSE_COMMAND, or the context ('docker context inspect default').",
    );
  });
});
