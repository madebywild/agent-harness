import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { detectLegacyAssets, runUHaulInitFlow } from "../src/u-haul.ts";
import { initGitRepo, mkTmpRepo } from "./helpers.ts";

test("detectLegacyAssets identifies default legacy paths", async () => {
  const cwd = await mkTmpRepo();
  await fs.writeFile(path.join(cwd, "AGENTS.md"), "# Prompt\n", "utf8");
  await fs.mkdir(path.join(cwd, ".claude/skills/reviewer"), { recursive: true });
  await fs.writeFile(path.join(cwd, ".claude/skills/reviewer/SKILL.md"), "# reviewer\n", "utf8");

  await fs.mkdir(path.join(cwd, ".agents/mcp_config.json"), { recursive: true });
  await fs.mkdir(path.join(cwd, ".mcp.json"));

  const detected = await detectLegacyAssets(cwd);

  assert.equal(detected.hasLegacyAssets, true);
  assert.ok(!detected.paths.includes(".mcp.json"));
  assert.ok(!detected.paths.includes(".agents/mcp_config.json"));
  assert.ok(detected.paths.includes("AGENTS.md"));
  assert.ok(detected.paths.includes(".claude/skills"));
  assert.deepEqual(detected.providers, ["claude", "codex"]);
});

test("runUHaulInitFlow imports all entity families, deletes legacy paths, enables providers, and applies", async () => {
  const cwd = await mkTmpRepo();
  await initGitRepo(cwd);

  await fs.writeFile(path.join(cwd, "AGENTS.md"), "# Codex Prompt\n\nUse codex tone.\n", "utf8");

  await fs.mkdir(path.join(cwd, ".claude/skills/reviewer"), { recursive: true });
  await fs.writeFile(
    path.join(cwd, ".claude/skills/reviewer/SKILL.md"),
    "---\nname: reviewer\ndescription: Review skill\n---\n\n# reviewer\n",
    "utf8",
  );

  await fs.writeFile(
    path.join(cwd, ".mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          browser: {
            command: "npx",
            args: ["@modelcontextprotocol/server-browser"],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  await fs.mkdir(path.join(cwd, ".claude/agents"), { recursive: true });
  await fs.writeFile(
    path.join(cwd, ".claude/agents/planner.md"),
    "---\nname: planner\ndescription: Plan tasks\n---\n\nPlan work in small steps.\n",
    "utf8",
  );

  await fs.mkdir(path.join(cwd, ".claude/commands"), { recursive: true });
  await fs.writeFile(
    path.join(cwd, ".claude/commands/fix.md"),
    '---\ndescription: "Fix an issue"\n---\n\nFix: $ARGUMENTS\n',
    "utf8",
  );

  await fs.writeFile(
    path.join(cwd, ".claude/settings.json"),
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              hooks: [
                {
                  type: "command",
                  command: "echo checking",
                },
              ],
            },
          ],
        },
        telemetry: {
          enabled: true,
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  await fs.mkdir(path.join(cwd, ".vscode"), { recursive: true });
  await fs.writeFile(path.join(cwd, ".vscode/settings.json"), JSON.stringify({ "editor.tabSize": 2 }, null, 2), "utf8");

  const summary = await runUHaulInitFlow({ cwd, force: false });

  assert.equal(summary.detected["prompt-section"], 1);
  assert.equal(summary.detected.skill, 1);
  assert.equal(summary.detected.mcp, 1);
  assert.equal(summary.detected.subagent, 1);
  assert.equal(summary.detected.hook, 1);
  assert.equal(summary.detected.settings, 2);
  assert.equal(summary.detected.command, 1);
  assert.deepEqual(summary.autoEnabledProviders, ["claude", "codex", "copilot"]);
  assert.ok(summary.apply.operations >= 0);

  assert.deepEqual(summary.deletedLegacyPaths, [
    ".claude/agents/planner.md",
    ".claude/commands/fix.md",
    ".claude/settings.json",
    ".claude/skills/reviewer/SKILL.md",
    ".mcp.json",
    ".vscode/settings.json",
    "AGENTS.md",
  ]);

  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".harness/src/prompt-sections/system/SECTION.md")));
  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".harness/src/skills/reviewer/SKILL.md")));
  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".harness/src/mcp/browser.json")));
  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".harness/src/subagents/planner.md")));
  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".harness/src/hooks/pre_tool_use.json")));
  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".harness/src/settings/claude.json")));
  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".harness/src/settings/copilot.json")));
  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".harness/src/commands/fix.md")));

  await assert.doesNotReject(async () => fs.stat(path.join(cwd, "AGENTS.md")));
  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".claude/skills/reviewer/SKILL.md")));
});

test("runUHaulInitFlow imports Codex inline lifecycle hooks and normalizes the feature flag", async () => {
  const cwd = await mkTmpRepo();
  await initGitRepo(cwd);

  await fs.mkdir(path.join(cwd, ".codex"), { recursive: true });
  await fs.writeFile(
    path.join(cwd, ".codex/config.toml"),
    `
[features]
codex_hooks = true

[[hooks.PreToolUse]]
matcher = "^Bash$"

[[hooks.PreToolUse.hooks]]
type = "command"
command = "python3 scripts/check-bash.py"
timeout = 30
statusMessage = "Checking Bash command"
`.trimStart(),
    "utf8",
  );

  const summary = await runUHaulInitFlow({ cwd, force: false });

  assert.equal(summary.detected.hook, 1);
  assert.equal(summary.imported.hook, 1);
  assert.deepEqual(summary.autoEnabledProviders, ["codex"]);
  assert.ok(summary.deletedLegacyPaths.includes(".codex/config.toml"));

  const canonicalHook = JSON.parse(
    await fs.readFile(path.join(cwd, ".harness/src/hooks/pre_tool_use.json"), "utf8"),
  ) as {
    events?: { pre_tool_use?: Array<{ statusMessage?: string; matcher?: string }> };
  };
  assert.equal(canonicalHook.events?.pre_tool_use?.[0]?.matcher, "^Bash$");
  assert.equal(canonicalHook.events?.pre_tool_use?.[0]?.statusMessage, "Checking Bash command");

  const rendered = await fs.readFile(path.join(cwd, ".codex/config.toml"), "utf8");
  assert.match(rendered, /hooks = true/u);
  assert.doesNotMatch(rendered, /codex_hooks/u);
  assert.match(rendered, /statusMessage = "Checking Bash command"/u);
});

test("runUHaulInitFlow imports standalone Codex hooks.json", async () => {
  const cwd = await mkTmpRepo();
  await initGitRepo(cwd);

  await fs.mkdir(path.join(cwd, ".codex"), { recursive: true });
  await fs.writeFile(
    path.join(cwd, ".codex/hooks.json"),
    JSON.stringify(
      {
        hooks: {
          PermissionRequest: [
            {
              matcher: "^Bash$",
              hooks: [
                {
                  type: "command",
                  command: "python3 scripts/permission.py",
                  statusMessage: "Checking approval request",
                },
                {
                  type: "prompt",
                  prompt: "parsed but skipped by Codex",
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  await assert.rejects(runUHaulInitFlow({ cwd, force: false }), /unsupported hook fields/u);
  const file = path.join(cwd, ".codex/hooks.json");
  const original = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(original.hooks.PermissionRequest[0].hooks.pop().type, "prompt");
  await fs.writeFile(file, JSON.stringify(original));
  const summary = await runUHaulInitFlow({ cwd, force: false });

  assert.equal(summary.detected.hook, 1);
  assert.equal(summary.imported.hook, 1);
  assert.ok(summary.deletedLegacyPaths.includes(".codex/hooks.json"));

  const canonicalHook = JSON.parse(
    await fs.readFile(path.join(cwd, ".harness/src/hooks/permission_request.json"), "utf8"),
  ) as {
    events?: { permission_request?: Array<{ command?: string; statusMessage?: string }> };
  };
  assert.equal(canonicalHook.events?.permission_request?.length, 1);
  assert.equal(canonicalHook.events?.permission_request?.[0]?.command, "python3 scripts/permission.py");
  assert.equal(canonicalHook.events?.permission_request?.[0]?.statusMessage, "Checking approval request");
});

test("runUHaulInitFlow preserves original files when an event cannot represent its matcher", async () => {
  const cwd = await mkTmpRepo();
  await initGitRepo(cwd);

  await fs.mkdir(path.join(cwd, ".codex"), { recursive: true });
  await fs.writeFile(
    path.join(cwd, ".codex/hooks.json"),
    JSON.stringify(
      {
        hooks: {
          UserPromptSubmit: [
            {
              matcher: "ignored-by-codex",
              hooks: [
                {
                  type: "command",
                  command: "python3 scripts/prompt.py",
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  await assert.rejects(runUHaulInitFlow({ cwd, force: false }), /unsupported hook group or matcher/u);
  assert.match(await fs.readFile(path.join(cwd, ".codex/hooks.json"), "utf8"), /ignored-by-codex/u);
});

test("runUHaulInitFlow resolves prompt conflicts by default precedence and supports precedence override", async () => {
  const cwdDefault = await mkTmpRepo();
  await initGitRepo(cwdDefault);
  await fs.writeFile(path.join(cwdDefault, "AGENTS.md"), "Codex prompt\n", "utf8");
  await fs.writeFile(path.join(cwdDefault, "CLAUDE.md"), "Claude prompt\n", "utf8");

  const defaultSummary = await runUHaulInitFlow({ cwd: cwdDefault, force: false });
  const defaultPrompt = await fs.readFile(
    path.join(cwdDefault, ".harness/src/prompt-sections/system/SECTION.md"),
    "utf8",
  );
  assert.equal(defaultSummary.precedence[0], "claude");
  assert.equal(defaultPrompt.trim(), "Claude prompt");
  assert.ok(
    defaultSummary.precedenceDrops.some(
      (drop) =>
        drop.entityType === "prompt-section" &&
        drop.id === "system" &&
        drop.keptProvider === "claude" &&
        drop.droppedProvider === "codex",
    ),
  );

  const cwdOverride = await mkTmpRepo();
  await initGitRepo(cwdOverride);
  await fs.writeFile(path.join(cwdOverride, "AGENTS.md"), "Codex prompt\n", "utf8");
  await fs.writeFile(path.join(cwdOverride, "CLAUDE.md"), "Claude prompt\n", "utf8");

  const overrideSummary = await runUHaulInitFlow({ cwd: cwdOverride, force: false, precedencePrimary: "codex" });
  const overridePrompt = await fs.readFile(
    path.join(cwdOverride, ".harness/src/prompt-sections/system/SECTION.md"),
    "utf8",
  );
  assert.equal(overrideSummary.precedence[0], "codex");
  assert.equal(overridePrompt.trim(), "Codex prompt");
});

test("runUHaulInitFlow applies deterministic collision suffixing including -<n>", async () => {
  const cwd = await mkTmpRepo();
  await initGitRepo(cwd);

  await fs.mkdir(path.join(cwd, ".claude/skills/foo"), { recursive: true });
  await fs.writeFile(path.join(cwd, ".claude/skills/foo/SKILL.md"), "# foo\n", "utf8");

  await fs.mkdir(path.join(cwd, ".claude/agents"), { recursive: true });
  await fs.writeFile(
    path.join(cwd, ".claude/agents/foo-command.md"),
    "---\nname: foo-command\ndescription: existing id\n---\n\nagent body\n",
    "utf8",
  );

  await fs.mkdir(path.join(cwd, ".claude/commands"), { recursive: true });
  await fs.writeFile(
    path.join(cwd, ".claude/commands/foo.md"),
    '---\ndescription: "Foo command"\n---\n\nBody\n',
    "utf8",
  );

  const summary = await runUHaulInitFlow({ cwd, force: false });

  assert.ok(
    summary.collisionRemaps.some(
      (remap) => remap.entityType === "command" && remap.fromId === "foo" && remap.toId === "foo-command-2",
    ),
  );
  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".harness/src/commands/foo-command-2.md")));
});

test("runUHaulInitFlow enforces git safety gate before deletion", async () => {
  const cwd = await mkTmpRepo();
  await fs.writeFile(path.join(cwd, "AGENTS.md"), "Prompt\n", "utf8");

  await assert.rejects(() => runUHaulInitFlow({ cwd, force: false }), /U_HAUL_GIT_WORKTREE_REQUIRED/u);
});

test("assertGitSafetyGate sanitizes GIT_DIR and GIT_WORK_TREE from environment", async () => {
  const cwd = await mkTmpRepo();
  await initGitRepo(cwd);
  await fs.writeFile(path.join(cwd, "AGENTS.md"), "Prompt\n", "utf8");

  const envsSeen: Array<NodeJS.ProcessEnv | undefined> = [];
  const mockExecFile: Parameters<typeof runUHaulInitFlow>[1]["execFile"] = async (_file, _args, options) => {
    envsSeen.push(options?.env);
    return { stdout: "true\n", stderr: "" };
  };

  process.env.GIT_DIR = "/tmp/fake";
  process.env.GIT_WORK_TREE = "/tmp/fake";
  try {
    await runUHaulInitFlow({ cwd, force: false }, { execFile: mockExecFile });
  } finally {
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
  }

  assert.ok(envsSeen.length >= 2, "execFile should be called at least twice for git safety gate");
  for (const env of envsSeen) {
    assert.ok(env !== undefined, "env should be passed to execFile");
    assert.equal(env.GIT_DIR, undefined, "GIT_DIR should be stripped");
    assert.equal(env.GIT_WORK_TREE, undefined, "GIT_WORK_TREE should be stripped");
    assert.equal(env.GIT_WORKTREE, undefined, "GIT_WORKTREE should be stripped");
  }
});

test("runUHaulInitFlow aborts on parse failure before init/deletion", async () => {
  const cwd = await mkTmpRepo();
  await initGitRepo(cwd);

  await fs.mkdir(path.join(cwd, ".claude/commands"), { recursive: true });
  await fs.writeFile(path.join(cwd, ".claude/commands/bad.md"), "This file has no command description\n", "utf8");

  await assert.rejects(() => runUHaulInitFlow({ cwd, force: false }), /U_HAUL_PARSE_FAILED/u);

  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".claude/commands/bad.md")));
  await assert.rejects(async () => fs.stat(path.join(cwd, ".harness")), /ENOENT/u);
});

test("runUHaulInitFlow preserves binary files in skills via base64 encoding", async () => {
  const cwd = await mkTmpRepo();
  await initGitRepo(cwd);

  await fs.mkdir(path.join(cwd, ".claude/skills/icons"), { recursive: true });
  await fs.writeFile(
    path.join(cwd, ".claude/skills/icons/SKILL.md"),
    "---\nname: icons\ndescription: Icon skill\n---\n\n# icons\n",
    "utf8",
  );
  // Write a binary file with null bytes (simulating a small PNG-like header)
  const binaryContent = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  await fs.writeFile(path.join(cwd, ".claude/skills/icons/icon.png"), binaryContent);

  const summary = await runUHaulInitFlow({ cwd, force: false });
  assert.equal(summary.imported.skill, 1);

  // The binary file should be written back with identical bytes
  const writtenBinary = await fs.readFile(path.join(cwd, ".harness/src/skills/icons/icon.png"));
  assert.deepEqual(writtenBinary, binaryContent);
});

test("runUHaulInitFlow rejects deletion of symlinked paths outside workspace", async () => {
  const cwd = await mkTmpRepo();
  await initGitRepo(cwd);

  // Create a directory outside the workspace
  const outsideDir = await mkTmpRepo();
  await fs.writeFile(path.join(outsideDir, "AGENTS.md"), "Outside workspace\n", "utf8");

  // Symlink .claude to the outside directory so legacy detection finds it but deletion would escape
  // We test this indirectly: create a real AGENTS.md for detection, then symlink a legacy skills dir
  await fs.writeFile(path.join(cwd, "AGENTS.md"), "Prompt\n", "utf8");

  const outsideSkillDir = await mkTmpRepo();
  await fs.mkdir(path.join(outsideSkillDir, "reviewer"), { recursive: true });
  await fs.writeFile(path.join(outsideSkillDir, "reviewer/SKILL.md"), "# reviewer\n", "utf8");

  await fs.mkdir(path.join(cwd, ".claude"), { recursive: true });
  await fs.symlink(outsideSkillDir, path.join(cwd, ".claude/skills"));

  await assert.rejects(() => runUHaulInitFlow({ cwd, force: false }), /symlink/u);

  // Outside directory should be untouched
  await assert.doesNotReject(async () => fs.stat(outsideSkillDir));
});

test("import rolls back earlier moves when a native file changes after discovery", async () => {
  const cwd = await mkTmpRepo();
  for (const file of ["AGENTS.md", "CLAUDE.md"]) await fs.writeFile(path.join(cwd, file), "Original\n");
  const execFile: NonNullable<Parameters<typeof runUHaulInitFlow>[1]>["execFile"] = async (_file, args) => {
    if (args.includes("--is-inside-work-tree")) await fs.writeFile(path.join(cwd, "CLAUDE.md"), "Concurrent edit\n");
    return { stdout: "true\n", stderr: "" };
  };
  await assert.rejects(runUHaulInitFlow({ cwd, force: false }, { execFile }), /Import source changed/u);
  assert.equal(await fs.readFile(path.join(cwd, "AGENTS.md"), "utf8"), "Original\n");
  assert.equal(await fs.readFile(path.join(cwd, "CLAUDE.md"), "utf8"), "Concurrent edit\n");
  await assert.rejects(fs.stat(path.join(cwd, ".harness")), { code: "ENOENT" });
});

test("forced import restores a pre-existing workspace and native files after partial publication, then retries", async (t) => {
  const cwd = await mkTmpRepo();
  await initGitRepo(cwd);
  const oldWorkspace = path.join(cwd, ".harness");
  await fs.mkdir(oldWorkspace);
  await fs.writeFile(path.join(oldWorkspace, "marker"), "prior workspace");
  for (const file of ["AGENTS.md", "CLAUDE.md"]) await fs.writeFile(path.join(cwd, file), file + "\n");
  const link = fs.link.bind(fs);
  let publications = 0;
  const fault = t.mock.method(fs, "link", async (src: string, dest: string) => {
    if (path.dirname(dest) === cwd && path.dirname(path.dirname(src)) === cwd && ++publications === 2)
      throw new Error("Injected file publication failure");
    return link(src, dest);
  });
  await assert.rejects(runUHaulInitFlow({ cwd, force: true }), /Injected file publication failure/u);
  fault.mock.restore();
  assert.equal(publications, 2);
  assert.deepEqual(await fs.readdir(oldWorkspace), ["marker"]);
  for (const file of ["AGENTS.md", "CLAUDE.md"])
    assert.equal(await fs.readFile(path.join(cwd, file), "utf8"), file + "\n");
  const retry = await runUHaulInitFlow({ cwd, force: true });
  assert.equal(retry.apply.errorDiagnostics, 0);
  assert.equal(await fs.readFile(path.join(oldWorkspace, ".backup/import/.harness/marker"), "utf8"), "prior workspace");
});

test("native commands reject unsupported fields and data formats before retirement", async () => {
  const cwd = await mkTmpRepo();
  await initGitRepo(cwd);
  const commands = path.join(cwd, ".claude/commands");
  await fs.mkdir(commands, { recursive: true });
  const command = path.join(commands, "review.md");
  const tagged = "---javascript\nlabel\n---\nBody\n";
  await fs.writeFile(command, tagged);
  await assert.rejects(runUHaulInitFlow({ cwd, force: false }), /Frontmatter must use YAML/u);
  assert.equal(await fs.readFile(command, "utf8"), tagged);
  const unsupported = "---\ndescription: Check\nunsupported-native-field: maintain\n---\nBody\n";
  await fs.writeFile(command, unsupported);
  const result = await runUHaulInitFlow({ cwd, force: false });
  assert.equal(result.diagnostics?.[0]?.code, "U_HAUL_COMMAND_FIELDS_UNSUPPORTED");
  assert.equal(await fs.readFile(command, "utf8"), unsupported);
  await assert.rejects(fs.stat(path.join(cwd, ".harness")), { code: "ENOENT" });
});

test("runUHaulInitFlow returns no-op summary when no legacy assets are present", async () => {
  const cwd = await mkTmpRepo();
  await initGitRepo(cwd);

  const summary = await runUHaulInitFlow({ cwd, force: false });

  assert.equal(summary.noOp, true);
  assert.equal(summary.detected["prompt-section"], 0);
  assert.equal(summary.detected.skill, 0);
  assert.equal(summary.detected.mcp, 0);
  assert.equal(summary.detected.subagent, 0);
  assert.equal(summary.detected.hook, 0);
  assert.equal(summary.detected.settings, 0);
  assert.equal(summary.detected.command, 0);
  assert.deepEqual(summary.deletedLegacyPaths, []);
});
