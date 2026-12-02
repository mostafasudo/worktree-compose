import net from "node:net";

/** True when binding `port` on `host` fails with EADDRINUSE. */
function bindFails(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (err: NodeJS.ErrnoException) => {
      resolve(err.code === "EADDRINUSE");
    });
    server.once("listening", () => {
      server.close(() => resolve(false));
    });
    server.listen({ port, host, exclusive: true });
  });
}

/**
 * True when something already listens on `port`. Docker publishes on all
 * interfaces, but local dev servers and Homebrew databases usually bind
 * 127.0.0.1 or ::1 only — and on macOS (BSD sockets, libuv's SO_REUSEADDR)
 * a wildcard bind succeeds next to them, so each address is probed. Only
 * EADDRINUSE counts as busy (no IPv6 → not busy).
 */
export async function isPortBusy(port: number): Promise<boolean> {
  for (const host of ["0.0.0.0", "127.0.0.1", "::1"]) {
    if (await bindFails(port, host)) return true;
  }
  return false;
}

/** Answers "is this host port taken?", remembering each answer for the run. */
export type PortProbe = (port: number) => Promise<boolean>;

export function cachedPortProbe(probe: PortProbe = isPortBusy): PortProbe {
  const answers = new Map<number, Promise<boolean>>();
  return (port) => {
    let answer = answers.get(port);
    if (!answer) {
      answer = probe(port);
      answers.set(port, answer);
    }
    return answer;
  };
}
