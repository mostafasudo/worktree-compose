import Table from "cli-table3";
import chalk from "chalk";
import { listWorktrees, worktreeLabel } from "../core/list.js";
import type { ListRow } from "../core/list.js";
import type { WorktreeSelector } from "../selectors.js";
import { print, warn } from "../utils/log.js";

/** `kibana exited (1)`, `web unhealthy`: the services that keep a stack from being fully up, a few of them. */
function troubled(row: ListRow): string {
  const names = row.services
    .filter(
      (s) =>
        s.health === "unhealthy" ||
        s.health === "starting" ||
        (s.state === "exited" && s.exitCode !== null && s.exitCode !== 0) ||
        ["created", "restarting", "dead", "paused"].includes(s.state),
    )
    .map((s) =>
      s.state === "running"
        ? `${s.name} ${s.health}`
        : s.state === "exited"
          ? `${s.name} exited (${s.exitCode})`
          : `${s.name} ${s.state}`,
    );
  if (names.length === 0) return "";
  return `: ${names.slice(0, 3).join(", ")}${names.length > 3 ? `, +${names.length - 3}` : ""}`;
}

function renderStatus(row: ListRow): string {
  switch (row.status) {
    case "up":
      return row.health === "unhealthy"
        ? chalk.red(`up, unhealthy${troubled(row)}`)
        : row.health === "starting"
          ? chalk.yellow(`up, starting${troubled(row)}`)
          : chalk.green("up");
    case "partial":
      return chalk.yellow(`partial ${row.running}/${row.total}${troubled(row)}`);
    case "exited":
      return chalk.yellow("exited");
    case "down":
      return chalk.red("down");
    default:
      return chalk.dim("?");
  }
}

export async function listCommand(
  options: { json?: boolean; quiet?: boolean; worktrees?: WorktreeSelector[] } = {},
): Promise<void> {
  const result = listWorktrees({ live: true }, { worktrees: options.worktrees });

  if (options.json) {
    // Keep stdout machine-readable: warnings go to stderr.
    for (const w of result.warnings) console.error(`⚠ ${w}`);
    console.log(JSON.stringify(result.rows, null, 2));
    return;
  }

  // After start/restart (`quiet`), the warnings were already printed.
  for (const w of options.quiet ? [] : result.warnings) warn(w);
  if (!options.quiet && result.isolationWarnings.length > 0) {
    warn(
      `${result.isolationWarnings.length} isolation warning(s) — run 'wtc doctor'`,
    );
  }

  if (result.rows.length === 0) {
    print(
      "\nNo extra worktrees found. Create one with:\n  git worktree add ../my-branch my-branch\n",
    );
    return;
  }

  // A stack with twenty ports does not fit on a line: the last two columns wrap
  // within the terminal's width.
  const width = Math.max(process.stdout.columns || 160, 100);
  const widest = (values: string[], cap: number) => Math.min(cap, Math.max(...values.map((v) => v.length))) + 2;
  const labels = result.rows.map((r) => {
    const label = worktreeLabel(r);
    return r.orphan ? `${label} (removed)` : r.unavailable ? `${label} (${r.unavailable})` : label;
  });
  const fixed = [
    7,
    widest(["Branch", ...labels, "main"], 40),
    widest(["Status", ...result.rows.map((r) => `partial 00/00${troubled(r)}`)], 34),
    widest(["URL", ...result.rows.map((r) => r.url ?? "-")], 34),
  ];
  const portsWidth = Math.max(24, width - fixed.reduce((a, b) => a + b, 0) - 6);
  const table = new Table({
    head: [
      chalk.white("Index"),
      chalk.white("Branch"),
      chalk.white("Status"),
      chalk.white("URL"),
      chalk.white("Ports"),
    ],
    colWidths: [...fixed, portsWidth],
    wordWrap: true,
  });

  table.push([
    chalk.dim("-"),
    chalk.dim("main"),
    chalk.dim("-"),
    chalk.dim("-"),
    chalk.dim(result.mainPorts.map((p) => `${p.service}:${p.port}`).join(" ")),
  ]);

  for (const row of result.rows) {
    const ports = Object.entries(row.ports)
      .map(([label, port]) => `${label}=${port}`)
      .join(" ");
    if (row.orphan || row.unavailable) {
      const note = row.orphan
        ? "removed"
        : row.unavailable === "missing"
          ? "locked, missing on disk"
          : "now the main checkout";
      table.push([
        chalk.dim(String(row.index)),
        chalk.dim(`${worktreeLabel(row)} (${note})`),
        renderStatus(row),
        chalk.dim("-"),
        chalk.dim(ports),
      ]);
      continue;
    }
    const url = row.url ?? "-";
    table.push([
      String(row.index),
      worktreeLabel(row),
      renderStatus(row),
      row.status === "up" || row.status === "partial" ? chalk.underline(url) : chalk.dim(url),
      ports,
    ]);
  }

  print(table.toString());

  if (result.rows.some((r) => r.orphan)) {
    print(
      chalk.dim(
        "(removed) = the worktree is gone but its stack/record remains. Run 'wtc prune' to tear it down.",
      ),
    );
  }
  if (result.rows.some((r) => r.unavailable === "missing")) {
    print(
      chalk.dim(
        "(locked, missing on disk) = remount it (e.g. an unmounted drive) to use it; wtc keeps its stack and index meanwhile.",
      ),
    );
  }
}
