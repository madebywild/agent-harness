import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HarnessEngine } from "../src/engine.ts";
import { resolveHarnessPaths } from "../src/paths.ts";
import { recordPendingOutput } from "../src/pending-outputs.ts";
import { validateRegistryRepo } from "../src/registry-validator.ts";
import { mkTmpRepo } from "./helpers.ts";

async function mkRegistry(files: Record<string, string>): Promise<string> {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "agent-harness-collision-registry-"));
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = path.join(repo, relativePath);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content, "utf8");
  }
  return repo;
}

const COLLISION_MANIFEST = JSON.stringify({ version: 1, title: "Corp", description: "Corp registry" }, null, 2);

test("a skill and a prompt-section may share an id (uniqueness is per entity kind)", async () => {
  const repo = await mkRegistry({
    "harness-registry.json": COLLISION_MANIFEST,
    "skills/engineering/deploy/SKILL.md": "# deploy\n\nDeploy skill.\n",
    "prompt-sections/engineering/deploy/SECTION.md":
      "---\nname: deploy\ndescription: Deploy guidance\n---\n\nDeploy rules.\n",
  });

  const result = await validateRegistryRepo({ repoPath: repo });
  assert.equal(result.valid, true, JSON.stringify(result.diagnostics));
});

test("two skills sharing an id across categories is a validation error", async () => {
  const repo = await mkRegistry({
    "harness-registry.json": COLLISION_MANIFEST,
    "skills/engineering/deploy/SKILL.md": "# deploy\n\nEngineering deploy.\n",
    "skills/pm/deploy/SKILL.md": "# deploy\n\nPM deploy.\n",
  });

  const result = await validateRegistryRepo({ repoPath: repo });
  assert.equal(result.valid, false);
  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === "REGISTRY_SKILL_DUPLICATE_ID"));
});

test("apply fails on unmanaged output collision", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();
  await engine.addPromptSection("system");
  await engine.enableProvider("codex");

  await fs.writeFile(path.join(cwd, "AGENTS.md"), "manual\n", "utf8");

  const result = await engine.apply();
  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === "OUTPUT_COLLISION_UNMANAGED"));
});

test("apply fails when different providers target the same output path", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();
  await engine.addPromptSection("system");
  await engine.enableProvider("codex");
  await engine.enableProvider("claude");

  await fs.writeFile(
    path.join(cwd, ".harness/src/prompt-sections/system/OVERRIDES.codex.yaml"),
    "version: 1\ntargetPath: shared/AGENTS.md\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(cwd, ".harness/src/prompt-sections/system/OVERRIDES.claude.yaml"),
    "version: 1\ntargetPath: shared/AGENTS.md\n",
    "utf8",
  );

  const result = await engine.apply();
  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === "OUTPUT_PATH_COLLISION"));
  assert.equal(result.writtenArtifacts.length, 0);
});

test("MCP conflict on duplicate server IDs with different values", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();
  await engine.enableProvider("codex");
  await engine.addMcp("one");
  await engine.addMcp("two");

  await fs.writeFile(
    path.join(cwd, ".harness/src/mcp/one.json"),
    JSON.stringify(
      {
        servers: {
          shared: {
            command: "node",
            args: ["a"],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  await fs.writeFile(
    path.join(cwd, ".harness/src/mcp/two.json"),
    JSON.stringify(
      {
        servers: {
          shared: {
            command: "node",
            args: ["b"],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const result = await engine.apply();
  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === "MCP_RENDER_FAILED"));
});

test("interrupted creation resumes only when the file is the one published by apply", async () => {
  const root = await mkTmpRepo();
  const engine = new HarnessEngine(root);
  await engine.init();
  await engine.enableProvider("codex");
  await engine.addPromptSection("system");
  const source = path.join(root, ".harness/src/prompt-sections/system/SECTION.md");
  await fs.writeFile(source, "Rules\n");
  const dest = path.join(root, "AGENTS.md");
  const paths = resolveHarnessPaths(root);
  await fs.writeFile(dest, "Rules\n");
  const other = path.join(root, "other");
  await fs.writeFile(other, "Rules\n");
  await recordPendingOutput(paths, "AGENTS.md", Buffer.from("Rules\n"), other);
  assert.ok((await engine.plan()).diagnostics.some((d) => d.code === "OUTPUT_COLLISION_UNMANAGED"));
  await recordPendingOutput(paths, "AGENTS.md", Buffer.from("Rules\n"), dest);
  const note = path.join(root, ".harness/.pending-outputs/notes.txt");
  await fs.writeFile(note, "keep");
  const resumed = await engine.apply();
  assert.equal(await fs.readFile(note, "utf8"), "keep");
  assert.ok(!resumed.diagnostics.some((d) => d.severity === "error"));
  assert.equal(resumed.operations.find((op) => op.path === "AGENTS.md")?.type, "noop");
  assert.deepEqual(resumed.nextLock.outputs[0]?.providers, ["codex"]);
});

test("an index entry alone cannot authorize an overwrite", async () => {
  const root = await mkTmpRepo();
  const engine = new HarnessEngine(root);
  await engine.init();
  await engine.enableProvider("codex");
  await engine.addPromptSection("system");
  const dest = path.join(root, "AGENTS.md");
  await fs.writeFile(dest, "user instructions");
  const index = resolveHarnessPaths(root).managedIndexFile;
  const state = JSON.parse(await fs.readFile(index, "utf8"));
  await fs.writeFile(index, JSON.stringify({ ...state, managedOutputPaths: ["AGENTS.md"] }));
  const result = await engine.apply();
  assert.ok(result.diagnostics.some((d) => d.code === "OUTPUT_COLLISION_UNMANAGED"));
  assert.equal(await fs.readFile(dest, "utf8"), "user instructions");
});

test("concurrent applies plan against the last committed output and keep edited shared files", async () => {
  const root = await mkTmpRepo();
  const engine = new HarnessEngine(root);
  await engine.init();
  await engine.enableProvider("codex");
  await engine.enableProvider("antigravity");
  await engine.addPromptSection("system");
  const results = await Promise.all([engine.apply(), new HarnessEngine(root).apply()]);
  assert.ok(results.every((r) => r.diagnostics.length === 0));
  assert.equal(results.flatMap((r) => r.writtenArtifacts).length, 1);
  const dest = path.join(root, "AGENTS.md");
  await fs.writeFile(dest, "user edits");
  await engine.disableProvider("antigravity");
  const changed = await engine.apply();
  assert.ok(changed.diagnostics.some((d) => d.code === "STALE_OUTPUT_MODIFIED"));
  assert.equal(await fs.readFile(dest, "utf8"), "user edits");
});

test("an interrupted managed update can be pruned after its source is disabled", async () => {
  const root = await mkTmpRepo();
  const engine = new HarnessEngine(root);
  await engine.init();
  await engine.enableProvider("codex");
  await engine.addPromptSection("system");
  await engine.apply();
  const dest = path.join(root, "AGENTS.md");
  const bytes = Buffer.from("updated by interrupted apply");
  await fs.writeFile(dest, bytes);
  await recordPendingOutput(resolveHarnessPaths(root), "AGENTS.md", bytes, dest);
  await engine.disableProvider("codex");
  const resumed = await engine.apply();
  assert.deepEqual(resumed.prunedArtifacts, ["AGENTS.md"]);
  await assert.rejects(fs.stat(dest), { code: "ENOENT" });
});

test("an output override cannot create provider artifacts in harness metadata", async () => {
  const root = await mkTmpRepo();
  const engine = new HarnessEngine(root);
  await engine.init();
  await engine.addPromptSection("system");
  await engine.enableProvider("codex");
  const override = path.join(root, ".harness/src/prompt-sections/system/OVERRIDES.codex.yaml");
  await fs.writeFile(override, "version: 1\ntargetPath: .harness/generated.md\n");
  const result = await engine.apply();
  assert.ok(result.diagnostics.some((d) => d.code === "OUTPUT_PATH_RESERVED"));
  await assert.rejects(fs.stat(path.join(root, ".harness/generated.md")), { code: "ENOENT" });
});

test("apply preserves conflicting local and canonical edits to a retained output", async () => {
  const root = await mkTmpRepo();
  const engine = new HarnessEngine(root);
  await engine.init();
  await engine.addPromptSection("system");
  await engine.enableProvider("codex");
  await engine.apply();
  const dest = path.join(root, "AGENTS.md");
  await fs.writeFile(dest, "Local change\n");
  await fs.writeFile(path.join(root, ".harness/src/prompt-sections/system/SECTION.md"), "Source change\n");
  const conflict = await engine.apply();
  assert.ok(conflict.diagnostics.some((d) => d.code === "STALE_OUTPUT_MODIFIED"));
  assert.equal(await fs.readFile(dest, "utf8"), "Local change\n");
  await fs.writeFile(dest, "Source change\n");
  assert.deepEqual((await engine.apply()).diagnostics, []);
});
