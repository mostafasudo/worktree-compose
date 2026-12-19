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
    expect(JSON.parse(read("plugin/plugin.json")).version).toBe(version);
    expect(JSON.parse(read("plugin/.cursor-plugin/plugin.json")).version).toBe(version);
    expect(JSON.parse(read("plugin-directory/.claude-plugin/plugin.json")).version).toBe(version);
  });

  it("bumps every copy of the version with `npm version`", () => {
    expect(JSON.parse(read("package.json")).scripts.version).toContain("node scripts/sync-version.mjs");
  });

  it("pins the plugin's MCP server to the released package version", () => {
    const { version } = JSON.parse(read("package.json"));
    const args = ["-y", `worktree-compose@${version}`, "mcp"];
    expect(JSON.parse(read("plugin/.mcp.json")).mcpServers.wtc).toEqual({ command: "npx", args });
    expect(JSON.parse(read("plugin/mcp.json"))).toEqual({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { wtc: { type: "stdio", command: "npx", args } },
    });
    expect(read("plugin/README.md")).toContain(`npx -y worktree-compose@${version} mcp`);
  });

  it("keeps the Agent Plugins manifest to the fields its schema allows", () => {
    const manifest = JSON.parse(read("plugin/plugin.json"));
    const allowed = ["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "extensions"];
    expect(manifest.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    expect(Object.keys(manifest).filter((key) => !allowed.includes(key))).toEqual([]);
    expect(manifest.name).toBe(JSON.parse(read("plugin/.claude-plugin/plugin.json")).name);
  });

  it("runs the Gemini CLI extension's MCP server in the user's workspace", () => {
    const server = JSON.parse(read("gemini-extension.json")).mcpServers.wtc;
    expect(server).toEqual({
      command: "npx",
      args: ["-y", "worktree-compose", "mcp"],
      cwd: "${workspacePath}",
    });
  });

  it("keeps the Claude plugin directory version to plain files the directory accepts", () => {
    const dir = "plugin-directory";
    const files = fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(path.join(root, dir), path.join(entry.parentPath ?? entry.path, entry.name)))
      .sort();
    expect(files).toEqual([".claude-plugin/icon.png", ".claude-plugin/plugin.json", "README.md", "skills/worktree-compose/SKILL.md"]);
    const manifest = JSON.parse(read(`${dir}/.claude-plugin/plugin.json`));
    expect(Object.keys(manifest).sort()).toEqual(["author", "description", "homepage", "keywords", "license", "name", "repository", "version"]);
    expect(manifest.name).toBe(JSON.parse(read("plugin/.claude-plugin/plugin.json")).name);
    for (const file of ["README.md", "skills/worktree-compose/SKILL.md"]) {
      // The directory reads "!`", "@" and "$" in Markdown as commands, file references or arguments.
      expect(read(`${dir}/${file}`)).not.toMatch(/!`|@|\$|overrides/i);
    }
  });
});
