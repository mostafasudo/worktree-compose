#!/usr/bin/env node
// Copies package.json's version into every file that repeats it: the Gemini CLI
// extension, the MCP Registry entry and the agent plugin, whose MCP server is
// pinned to the release it ships with. `npm version <patch|minor|major>` runs
// this through the "version" script, so a release bump needs no other edit.
// Edits text in place, so each file keeps its formatting.
import fs from "node:fs";

const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
const SEMVER = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`;

function edit(file, ...rules) {
  let text = fs.readFileSync(file, "utf8");
  for (const [pattern, replacement] of rules) {
    if (!pattern.test(text)) throw new Error(`${file}: nothing matches ${pattern}`);
    text = text.replace(new RegExp(pattern.source, "g"), replacement);
  }
  fs.writeFileSync(file, text);
}

const versionField = [new RegExp(`"version": "${SEMVER}"`), `"version": "${version}"`];
const npxPin = [new RegExp(`worktree-compose@${SEMVER}`), `worktree-compose@${version}`];

edit("gemini-extension.json", versionField);
edit("server.json", versionField);
edit("plugin/.claude-plugin/plugin.json", versionField);
edit("plugin/plugin.json", versionField);
edit("plugin/.cursor-plugin/plugin.json", versionField);
edit("plugin-directory/.claude-plugin/plugin.json", versionField);
edit("plugin/.mcp.json", npxPin);
edit("plugin/mcp.json", npxPin);
edit("plugin/README.md", npxPin);

console.log(`Synced version ${version}`);
