import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

describe("agent tool setup files", () => {
  it("ships the same agent skill to every client", () => {
    const skill = read("SKILL.md");
    expect(read("plugin/skills/worktree-compose/SKILL.md")).toBe(skill);
    expect(read("skills/worktree-compose/SKILL.md")).toBe(skill);
  });

  it("keeps the extension and plugin versions in step with package.json", () => {
    const { version } = JSON.parse(read("package.json"));
    expect(JSON.parse(read("gemini-extension.json")).version).toBe(version);
    expect(JSON.parse(read("plugin/.claude-plugin/plugin.json")).version).toBe(version);
  });

  it("runs the Gemini CLI extension's MCP server in the user's workspace", () => {
    const server = JSON.parse(read("gemini-extension.json")).mcpServers.wtc;
    expect(server).toEqual({
      command: "npx",
      args: ["-y", "worktree-compose", "mcp"],
      cwd: "${workspacePath}",
    });
  });
});
