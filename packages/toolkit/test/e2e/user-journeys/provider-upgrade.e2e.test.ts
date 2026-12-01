import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { initGitRepo, mkTmpRepo } from "../../helpers.ts";
import { runHarnessCli, runHarnessCliExpectFailure } from "../cli-helpers.ts";

test("upgrade preserves ownership, blocks unsafe moves and converges after shared providers change", {
  timeout: 120000,
}, async () => {
  const root = await mkTmpRepo();
  const cli = (...args: string[]) => runHarnessCli(root, args);
  const file = (name: string) => path.join(root, name);
  const json = async (name: string) => JSON.parse(await fs.readFile(file(name), "utf8"));
  const write = async (name: string, value: unknown) => fs.writeFile(file(name), JSON.stringify(value));
  await cli("init");
  await cli("provider", "enable", "codex");
  await cli("add", "skill", "lookup");
  const manifestPath = ".harness/manifest.json";
  const manifest = await json(manifestPath);
  const lookup = manifest.entities.find((entity: { id: string }) => entity.id === "lookup");
  const sidecar = lookup.overrides.antigravity;
  delete lookup.overrides.antigravity;
  await write(manifestPath, manifest);
  await fs.unlink(file(sidecar));
  const asset = Buffer.from([255, 254, 128]);
  await fs.writeFile(file(".harness/src/skills/lookup/icon.bin"), asset);
  const previousBytes = Buffer.from(asset.toString("utf8"));
  const old = ".codex/skills/lookup/icon.bin";
  const dest = ".agents/skills/lookup/icon.bin";
  await fs.mkdir(path.dirname(file(old)), { recursive: true });
  await fs.writeFile(file(old), previousBytes);
  const lockPath = ".harness/manifest.lock.json";
  const indexPath = ".harness/managed-index.json";
  const hash = createHash("sha256").update(previousBytes).digest("hex");
  await write(lockPath, {
    ...(await json(lockPath)),
    version: 1,
    outputs: [{ path: old, provider: "codex", ownerEntityIds: ["lookup"], contentSha256: hash }],
  });
  await write(indexPath, { ...(await json(indexPath)), managedOutputPaths: [old, dest] });
  await cli("migrate", "--dry-run");
  assert.equal((await json(lockPath)).version, 1);
  await cli("migrate");
  assert.deepEqual((await json(indexPath)).managedOutputPaths, [old]);
  assert.deepEqual((await json(lockPath)).outputs, [
    { path: old, providers: ["codex"], ownerEntityIds: ["lookup"], contentSha256: hash },
  ]);
  await fs.writeFile(file(old), "user edits");
  const edited = await runHarnessCliExpectFailure(root, ["apply", "--json"]);
  assert.match(edited.stdout, /STALE_OUTPUT_MODIFIED/u);
  assert.equal(await fs.readFile(file(old), "utf8"), "user edits");
  await assert.rejects(fs.stat(file(dest)), { code: "ENOENT" });
  await fs.writeFile(file(old), previousBytes);
  await fs.mkdir(path.dirname(file(dest)), { recursive: true });
  await fs.writeFile(file(dest), asset);
  const unmanaged = await runHarnessCliExpectFailure(root, ["apply", "--json"]);
  assert.match(unmanaged.stdout, /OUTPUT_COLLISION_UNMANAGED/u);
  assert.deepEqual(await fs.readFile(file(old)), previousBytes);
  await fs.unlink(file(dest));
  await cli("apply");
  assert.deepEqual(await fs.readFile(file(dest)), asset);
  await assert.rejects(fs.stat(file(old)), { code: "ENOENT" });
  assert.ok(!(await json(indexPath)).managedSourcePaths.includes(sidecar));
  await cli("provider", "enable", "antigravity");
  await write(sidecar, { version: 1, enabled: true });
  await cli("apply");
  assert.ok((await json(indexPath)).managedSourcePaths.includes(sidecar));
  const owners = async () =>
    (await json(lockPath)).outputs.find((row: { path: string }) => row.path === dest).providers;
  assert.deepEqual(await owners(), ["antigravity", "codex"]);
  await write(sidecar, { version: 1, enabled: false });
  const visibility = await runHarnessCliExpectFailure(root, ["apply", "--json"]);
  assert.match(visibility.stdout, /SHARED_OUTPUT_VISIBILITY/u);
  assert.deepEqual(await owners(), ["antigravity", "codex"]);
  assert.deepEqual(await fs.readFile(file(dest)), asset);
  await write(sidecar, { version: 1, enabled: true });
  await cli("provider", "disable", "codex");
  await cli("apply");
  assert.deepEqual(await owners(), ["antigravity"]);
  const plan = JSON.parse((await cli("plan", "--json")).stdout).data.result;
  assert.ok(plan.operations.every((op: { type: string }) => op.type === "noop"));
  assert.deepEqual(await fs.readFile(file(dest)), asset);
});

test("Antigravity native imports preserve named hooks, subagents, binary skills and unrelated files", {
  timeout: 60000,
}, async () => {
  const root = await mkTmpRepo();
  await initGitRepo(root);
  async function put(name: string, bytes: string | Buffer) {
    const dest = path.join(root, name);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, bytes);
  }
  const bytes = Buffer.from([200, 255, 1, 2]);
  await put("AGENTS.md", "Team instructions\n");
  await put(".agents/GEMINI.md", "Only for Google\n");
  await put(".agents/skills/look/SKILL.md", "---\nname: look\ndescription: Inspect files\n---\nLook carefully.\n");
  await put(".agents/skills/look/icon.bin", bytes);
  await put(".agents/skills/look/check.sh", "#!/bin/sh\ntrue\n");
  await fs.chmod(path.join(root, ".agents/skills/look/check.sh"), 0o755);
  await put(".agents/agents/notes.txt", "unmanaged");
  await put(
    ".agents/agents/reader.md",
    "---\nname: reader\ndescription: Read files\ntools: [read_file]\nmodel: flash\nmainAgent: false\n---\nRead.\n",
  );
  const nested = ".agents/agents/writer/agent.md";
  const agent =
    "---\nname: writer\ndescription: Check writing\nskills: [skills/style]\n---\nUse the local style guide.\n";
  const guide = ".agents/agents/writer/skills/style/SKILL.md";
  await put(nested, agent);
  await put(guide, "Local style guide\n");
  await put(".agents/agents/writer.md", agent);
  const conflict = await runHarnessCliExpectFailure(root, ["init", "--u-haul"]);
  assert.match(conflict.stderr, /agent name 'writer' also appears/u);
  assert.equal(await fs.readFile(path.join(root, nested), "utf8"), agent);
  await fs.unlink(path.join(root, ".agents/agents/writer.md"));
  const hooks = {
    review: {
      PreToolUse: [{ matcher: "read_file", hooks: [{ command: "echo read", type: "command", timeout: 3 }] }],
      Stop: [{ command: "echo stop", type: "command" }],
    },
  };
  await put(".agents/hooks.json", JSON.stringify(hooks));
  await put(
    ".agents/mcp_config.json",
    JSON.stringify({
      mcpServers: { docs: { serverUrl: "https://example.test/mcp", headers: { "X-Project": "team" } } },
    }),
  );
  await runHarnessCli(root, ["init", "--u-haul", "--json"]);
  const read = (name: string) => fs.readFile(path.join(root, name), "utf8");
  assert.deepEqual(JSON.parse(await read(".harness/manifest.json")).providers.enabled, ["antigravity"]);
  assert.deepEqual(JSON.parse(await read(".agents/hooks.json")), hooks);
  assert.match(await read(".agents/agents/reader.md"), /read_file/u);
  assert.match(await read(nested), /skills: \["skills\/style"\]/u);
  const writer = JSON.parse(await read(".harness/src/subagents/writer.overrides.antigravity.yaml"));
  assert.equal(writer.targetPath, nested);
  assert.deepEqual(writer.options.skills, ["skills/style"]);
  assert.equal(await read(guide), "Local style guide\n");
  assert.equal(await read(".harness/.backup/import/" + nested), agent);
  const managed = JSON.parse(await read(".harness/managed-index.json")).managedOutputPaths;
  assert.ok(managed.includes(nested));
  assert.ok(!managed.includes(guide));
  assert.equal(await read(".agents/agents/notes.txt"), "unmanaged");
  assert.equal(await read(".agents/GEMINI.md"), "Only for Google\n");
  assert.equal((await fs.stat(path.join(root, ".harness/src/skills/look/check.sh"))).mode & 0o111, 0o111);
  assert.deepEqual(await fs.readFile(path.join(root, ".agents/skills/look/icon.bin")), bytes);
  assert.deepEqual(JSON.parse(await read(".agents/mcp_config.json")).mcpServers.docs.headers, { "X-Project": "team" });
  assert.deepEqual(await fs.readFile(path.join(root, ".harness/.backup/import/.agents/skills/look/icon.bin")), bytes);
  const writerOverride = ".harness/src/subagents/writer.overrides.antigravity.yaml";
  const applied = await read(nested);
  for (const [field, value] of [
    ["model", "flash"],
    ["commandExecutionPolicy", "sandbox"],
  ] as const) {
    await put(writerOverride, JSON.stringify({ ...writer, options: { ...writer.options, [field]: [value] } }));
    const invalid = await runHarnessCliExpectFailure(root, ["apply", "--json"]);
    assert.ok(
      JSON.parse(invalid.stdout).data.result.diagnostics.some((d: { message: string }) =>
        d.message.includes("Invalid Antigravity agent " + field),
      ),
    );
    assert.equal(await read(nested), applied);
  }
});

test("Codex rejects shadowed role names before it writes either file", { timeout: 60000 }, async () => {
  const root = await mkTmpRepo();
  const cli = (...args: string[]) => runHarnessCli(root, args);
  await cli("init");
  await cli("provider", "enable", "codex");
  for (const id of ["alpha", "beta"]) {
    await cli("add", "subagent", id);
    await fs.writeFile(
      path.join(root, `.harness/src/subagents/${id}.md`),
      `---\nname: duplicate-role\ndescription: Check ${id}.\n---\nReview ${id}.\n`,
    );
  }
  const rejected = await runHarnessCliExpectFailure(root, ["apply", "--json"]);
  const diagnostics = JSON.parse(rejected.stdout).data.result.diagnostics;
  const collision = diagnostics.find((d: { code: string }) => d.code === "CODEX_AGENT_NAME_COLLISION");
  assert.match(collision?.message ?? "", /alpha\.toml.*beta\.toml.*duplicate-role/u);
  for (const id of ["alpha", "beta"]) {
    await assert.rejects(fs.stat(path.join(root, `.codex/agents/${id}.toml`)), { code: "ENOENT" });
  }
  await fs.writeFile(
    path.join(root, ".harness/src/subagents/beta.overrides.codex.yaml"),
    "version: 1\nenabled: false\n",
  );
  await cli("apply");
  assert.match(await fs.readFile(path.join(root, ".codex/agents/alpha.toml"), "utf8"), /duplicate-role/u);
  await assert.rejects(fs.stat(path.join(root, ".codex/agents/beta.toml")), { code: "ENOENT" });
});
