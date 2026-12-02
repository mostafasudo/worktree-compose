import {
  allocatableMappings,
  allocatePort,
  allocateWorktreePorts,
  allocationEnv,
  mappingLabel,
  portLabel,
  portsByLabel,
  portVariables,
  resolveWorktreePorts,
} from "../../src/ports/allocate.js";
import type { PortMapping } from "../../src/ports/types.js";

describe("allocatePort", () => {
  it("computes 20000 + default + index", () => {
    expect(allocatePort(8000, 1)).toBe(28001);
    expect(allocatePort(5173, 2)).toBe(25175);
    expect(allocatePort(5434, 1)).toBe(25435);
    expect(allocatePort(6380, 3)).toBe(26383);
  });

  it("falls back for high default ports", () => {
    expect(allocatePort(50000, 1)).toBe(50100);
  });

  it("throws for impossible ports", () => {
    expect(() => allocatePort(60000, 100)).toThrow(/out of valid range/);
  });

  it("honours a custom portStride", () => {
    expect(allocatePort(8000, 2, 100)).toBe(28200);
    expect(allocatePort(8081, 1, 100)).toBe(28181);
    expect(allocatePort(8081, 2, 100)).toBe(28281);
    // stride defaults to 1 (current behaviour)
    expect(allocatePort(8000, 2)).toBe(28002);
  });
});

describe("allocateWorktreePorts", () => {
  const mappings: PortMapping[] = [
    {
      serviceName: "postgres",
      envVar: "POSTGRES_PORT",
      defaultPort: 5434,
      containerPort: 5432,
      raw: "${POSTGRES_PORT:-5434}:5432",
    },
    {
      serviceName: "backend",
      envVar: "BACKEND_PORT",
      defaultPort: 8000,
      containerPort: 8000,
      raw: "${BACKEND_PORT:-8000}:8000",
    },
    {
      serviceName: "nginx",
      envVar: null,
      defaultPort: 8080,
      containerPort: 80,
      raw: "8080:80",
    },
  ];

  it("allocates ports for overridable services only", () => {
    const result = allocateWorktreePorts(mappings, 1);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      serviceName: "postgres",
      envVar: "POSTGRES_PORT",
      port: 25435,
      containerPort: 5432,
      defaultPort: 5434,
    });
    expect(result[1]).toEqual({
      serviceName: "backend",
      envVar: "BACKEND_PORT",
      port: 28001,
      containerPort: 8000,
      defaultPort: 8000,
    });
  });

  it("skips raw port mappings (no envVar)", () => {
    const result = allocateWorktreePorts(mappings, 1);
    const names = result.map((a) => a.serviceName);
    expect(names).not.toContain("nginx");
  });

  it("produces different ports for different worktree indices", () => {
    const r1 = allocateWorktreePorts(mappings, 1);
    const r2 = allocateWorktreePorts(mappings, 2);

    expect(r1[0].port).not.toBe(r2[0].port);
    expect(r1[1].port).not.toBe(r2[1].port);
  });

  it("applies the portStride to each worktree index", () => {
    const r1 = allocateWorktreePorts(mappings, 1, 100);
    const r2 = allocateWorktreePorts(mappings, 2, 100);

    // postgres default 5434, backend default 8000
    expect(r1.map((a) => a.port)).toEqual([25534, 28100]);
    expect(r2.map((a) => a.port)).toEqual([25634, 28200]);
  });
});

describe("cross-worktree collision detection", () => {
  // Clustered defaults: six mock ports (8081-8086) bunched together, plus
  // spread-out api/web/temporal/mtls. Adjacent worktrees collide at stride 1.
  const clustered: PortMapping[] = [
    { serviceName: "api", defaultPort: 3000 },
    { serviceName: "web", defaultPort: 5173 },
    { serviceName: "temporal", defaultPort: 8233 },
    { serviceName: "mtls", defaultPort: 8444 },
    { serviceName: "mock-api", defaultPort: 8081 },
    { serviceName: "mock-oauth2-auth", defaultPort: 8082 },
    { serviceName: "mock-oauth2-res", defaultPort: 8083 },
    { serviceName: "mock-jwt", defaultPort: 8085 },
    { serviceName: "mock-sentinel", defaultPort: 8086 },
  ].map((s) => ({
    ...s,
    envVar: s.serviceName.toUpperCase().replace(/[^A-Z0-9]/g, "_") + "_PORT",
    containerPort: s.defaultPort,
    raw: `\${X:-${s.defaultPort}}:${s.defaultPort}`,
  }));

  it("the formula alone would collide between worktrees 1 and 2", () => {
    const one = allocateWorktreePorts(clustered, 1).map((a) => a.port);
    const two = allocateWorktreePorts(clustered, 2).map((a) => a.port);
    expect(one.filter((p) => two.includes(p)).sort()).toEqual([28083, 28084, 28087]);
  });

  it("resolves around the ports another worktree holds, keeping the formula where it is free", () => {
    const one = resolveWorktreePorts(clustered, 1);
    const held = new Set(one.map((a) => a.port));
    const two = resolveWorktreePorts(clustered, 2, 1, [], { taken: held });

    expect(two.map((a) => a.port).filter((p) => held.has(p))).toEqual([]);
    expect(new Set(two.map((a) => a.port)).size).toBe(two.length);
    // Untouched services stay on their formula ports.
    expect(two.find((a) => a.serviceName === "api")!.port).toBe(23002);
    expect(two.find((a) => a.serviceName === "web")!.port).toBe(25175);
    // A moved port goes to the next free one above it, not onto a neighbour's formula port.
    const formula = new Set(allocateWorktreePorts(clustered, 2).map((a) => a.port));
    const moved = two.filter((a) => !formula.has(a.port));
    expect(moved.length).toBe(3);
  });
});

describe("resolveWorktreePorts", () => {
  const api: PortMapping = { serviceName: "api", envVar: "API_PORT", defaultPort: 3000, containerPort: 3000, raw: "${API_PORT:-3000}:3000" };
  const db: PortMapping = { serviceName: "db", envVar: "DB_PORT", defaultPort: 5432, containerPort: 5432, raw: "${DB_PORT:-5432}:5432" };
  const web: PortMapping = { serviceName: "web", envVar: null, defaultPort: 8080, containerPort: 80, raw: "8080:80" };

  it("equals the formula when nothing is recorded or taken", () => {
    expect(resolveWorktreePorts([api, db], 3).map((a) => a.port)).toEqual(
      allocateWorktreePorts([api, db], 3).map((a) => a.port),
    );
  });

  it("keeps the ports a worktree already holds, whatever the formula says now", () => {
    const result = resolveWorktreePorts([api, db, web], 1, 100, [web], {
      recorded: { API_PORT: 23001, "web:8080": 28081 },
    });
    expect(portsByLabel(result)).toEqual({ API_PORT: 23001, DB_PORT: 25532, "web:8080": 28081 });
  });

  it("moves a held port that someone else has taken, and only that one", () => {
    const result = resolveWorktreePorts([api, db], 1, 1, [], {
      recorded: { API_PORT: 23001, DB_PORT: 25433 },
      taken: new Set([23001]),
    });
    expect(portsByLabel(result)).toEqual({ API_PORT: 23002, DB_PORT: 25433 });
  });

  it("gives two services with the same default port different ports instead of failing", () => {
    const other = { ...api, serviceName: "admin", envVar: "ADMIN_PORT" };
    const result = resolveWorktreePorts([api, other], 1);
    expect(portsByLabel(result)).toEqual({ API_PORT: 23001, ADMIN_PORT: 23002 });
  });

  it("leaves a hardcoded port with nowhere to move unallocated, and fails for a variable's", () => {
    const high: PortMapping = { serviceName: "edge", envVar: null, defaultPort: 65500, containerPort: 80, raw: "65500:80" };
    expect(resolveWorktreePorts([api, high], 1, 1, [high]).map((a) => a.serviceName)).toEqual(["api"]);
    expect(() => resolveWorktreePorts([{ ...high, envVar: "X_PORT" }], 1)).toThrow(/out of valid range/);
  });

  it("names every port: its variable, or WTC_<SERVICE>_PORT for a hardcoded one", () => {
    const second: PortMapping = { serviceName: "web", envVar: null, defaultPort: 8443, containerPort: 443, raw: "8443:443" };
    const result = resolveWorktreePorts([api, web, second], 1, 1, [web, second]);
    expect(result.map((a) => a.variable)).toEqual(["API_PORT", "WTC_WEB_PORT", "WTC_WEB_443_PORT"]);
    expect([...portVariables([api, web, second]).values()]).toEqual(["API_PORT", "WTC_WEB_PORT", "WTC_WEB_443_PORT"]);
    expect(mappingLabel(web)).toBe("web:8080");
    expect(mappingLabel(api)).toBe("API_PORT");
  });

  it("steps aside when the project already has a variable called like a generated name", () => {
    const declared: PortMapping = { serviceName: "proxy", envVar: "WTC_WEB_PORT", defaultPort: 9000, containerPort: 9000, raw: "${WTC_WEB_PORT:-9000}:9000" };
    expect([...portVariables([declared, web]).values()]).toEqual(["WTC_WEB_PORT", "WTC_WEB_PORT_2"]);
    const result = resolveWorktreePorts([declared, web], 1, 1, [web]);
    expect(allocationEnv(result)).toEqual({ WTC_WEB_PORT: "29001", WTC_WEB_PORT_2: "28081" });
  });

  it("exports generated names for compose and env files, next to the variables", () => {
    const result = resolveWorktreePorts([api, web], 1, 1, [web]);
    expect(allocationEnv(result)).toEqual({ API_PORT: "23001", WTC_WEB_PORT: "28081" });
  });
});

describe("allocationEnv", () => {
  it("maps allocated ports to string environment values", () => {
    const env = allocationEnv([
      {
        serviceName: "postgres",
        envVar: "POSTGRES_PORT",
        port: 25434,
        containerPort: 5432,
      },
      {
        serviceName: "backend",
        envVar: "BACKEND_PORT",
        port: 28001,
        containerPort: 8000,
      },
    ]);

    expect(env).toEqual({ POSTGRES_PORT: "25434", BACKEND_PORT: "28001" });
  });

  it("returns an empty object when nothing is allocatable", () => {
    expect(allocationEnv([])).toEqual({});
  });
});

describe("allocation with runtime-remapped hardcoded ports", () => {
  const declared: PortMapping = {
    serviceName: "api",
    envVar: "API_PORT",
    defaultPort: 3000,
    containerPort: 3000,
    raw: "${API_PORT:-3000}:3000",
  };
  const web: PortMapping = { serviceName: "web", envVar: null, defaultPort: 8080, containerPort: 80, raw: "8080:80" };
  const dnsTcp: PortMapping = { serviceName: "dns", envVar: null, defaultPort: 53, containerPort: 53, raw: "53:53/tcp" };
  const dnsUdp: PortMapping = { serviceName: "dns", envVar: null, defaultPort: 53, containerPort: 53, raw: "53:53/udp" };
  const range: PortMapping = {
    serviceName: "ftp",
    envVar: null,
    defaultPort: 21000,
    containerPort: 21000,
    raw: "21000-21010:21000-21010",
    range: true,
  };

  it("allocates remapped hardcoded ports with no variable, by their default port", () => {
    const result = allocateWorktreePorts([declared, web], 2, 1, [web]);
    expect(result).toEqual([
      { serviceName: "api", envVar: "API_PORT", port: 23002, containerPort: 3000, defaultPort: 3000 },
      { serviceName: "web", envVar: null, port: 28082, containerPort: 80, defaultPort: 8080 },
    ]);
    // Only the variable is exported to compose; the remapped port has none.
    expect(allocationEnv(result)).toEqual({ API_PORT: "23002" });
  });

  it("gives one port to a host port published twice (tcp + udp) instead of failing", () => {
    const result = allocateWorktreePorts([dnsTcp, dnsUdp], 1, 1, [dnsTcp, dnsUdp]);
    expect(result.map((a) => [a.defaultPort, a.port])).toEqual([[53, 20054]]);
  });

  it("gives one port to a variable repeated with the same default (tcp + udp)", () => {
    const tcp = { ...declared, raw: "${API_PORT:-3000}:3000/tcp" };
    const udp = { ...declared, raw: "${API_PORT:-3000}:3000/udp" };
    expect(allocateWorktreePorts([tcp, udp], 1)).toHaveLength(1);
  });

  it("keeps a variable with two different defaults as before: one allocation each, the last one exported", () => {
    const other = { ...declared, defaultPort: 3001, raw: "${API_PORT:-3001}:3001" };
    const result = allocateWorktreePorts([declared, other], 1);
    expect(result.map((a) => a.port)).toEqual([23001, 23002]);
    expect(allocationEnv(result)).toEqual({ API_PORT: "23002" });
  });

  it("leaves a hardcoded port with nowhere to move as it is, instead of failing", () => {
    const high: PortMapping = { serviceName: "x", envVar: null, defaultPort: 65500, containerPort: 65500, raw: "65500:65500" };
    expect(allocateWorktreePorts([declared, high], 1, 1, [high]).map((a) => a.serviceName)).toEqual(["api"]);
    // A declared variable that cannot move still fails, as before.
    expect(() => allocateWorktreePorts([{ ...high, envVar: "X_PORT" }], 1)).toThrow(/out of valid range/);
  });

  it("never allocates a remapped port whose default port a variable already covers, or a range", () => {
    const sameDefault = { ...web, defaultPort: 3000, raw: "3000:3001" };
    expect(allocatableMappings([declared, sameDefault, range], [sameDefault, range])).toEqual([declared]);
  });

  it("labels remapped ports <service>:<default port>", () => {
    const result = allocateWorktreePorts([declared, web], 1, 1, [web]);
    expect(result.map(portLabel)).toEqual(["API_PORT", "web:8080"]);
    expect(portsByLabel(result)).toEqual({ API_PORT: 23001, "web:8080": 28081 });
  });
});
