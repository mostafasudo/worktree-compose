import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";

const root = process.cwd();

// pnpm 9 and 10 read overrides from package.json (10 ignores the yaml's when
// package.json has any); pnpm 11 and later, Dependabot's among them, only from
// pnpm-workspace.yaml. CI runs pnpm 10, so a fix made in one copy alone would
// pass CI and be dropped by the next Dependabot lockfile refresh.
it("keeps package.json's pnpm overrides and pnpm-workspace.yaml's the same", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const workspace = parse(fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8"));
  expect(workspace.overrides).toEqual(pkg.pnpm?.overrides);
  expect(Object.keys(workspace.overrides ?? {}).length).toBeGreaterThan(0);
});
