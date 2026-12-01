import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { handleInit } from "../src/cli/handlers/init.ts";
import { buildDelegatedInitTask, launchDelegatedInit } from "../src/delegated-init.ts";
import { mkTmpRepo } from "./helpers.ts";

class FakeChildProcess extends EventEmitter {
  emitExit(code: number | null, signal: NodeJS.Signals | null = null) {
    this.emit("exit", code, signal);
  }

  emitError(error: Error) {
    this.emit("error", error);
  }
}

test("launchDelegatedInit uses the selected provider CLI with the shared bootstrap task", async () => {
  const calls: Array<{
    command: string;
    args: readonly string[];
    cwd: string;
  }> = [];

  await launchDelegatedInit(
    {
      cwd: "/tmp/project",
      env: {},
      provider: "codex",
    },
    (command, args, options) => {
      calls.push({ command, args, cwd: options.cwd });
      const child = new FakeChildProcess();
      queueMicrotask(() => child.emitExit(0));
      return child;
    },
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.command, "codex");
  assert.equal(calls[0]?.cwd, "/tmp/project");
  assert.deepEqual(calls[0]?.args, ["exec", "--sandbox", "workspace-write", buildDelegatedInitTask()]);
});

for (const [provider, binary] of [
  ["cursor", "cursor-agent"],
  ["antigravity", "agy"],
] as const) {
  test("launchDelegatedInit launches " + provider + " in the project directory", async () => {
    await launchDelegatedInit({ cwd: "/tmp/project", env: {}, provider }, (command, args, options) => {
      assert.equal(command, binary);
      assert.deepEqual(args, ["-p", buildDelegatedInitTask()]);
      assert.equal(options.cwd, "/tmp/project");
      const child = new FakeChildProcess();
      queueMicrotask(() => child.emitExit(0));
      return child;
    });
  });
}

test("handleInit auto-applies the delegate preset and launches the selected provider", async () => {
  const cwd = await mkTmpRepo();
  let launchedProvider: string | undefined;

  const output = await handleInit(
    {
      force: false,
      delegate: "antigravity",
      json: false,
    },
    {
      cwd,
      env: {},
      stdout: () => {},
      stderr: () => {},
      now: () => 0,
      isTty: true,
      isCi: false,
    },
    {
      launchDelegate: async ({ provider }) => {
        const manifest = JSON.parse(await fs.readFile(path.join(cwd, ".harness/manifest.json"), "utf8"));
        assert.ok(manifest.providers.enabled.includes(provider));
        launchedProvider = provider;
      },
    },
  );

  assert.equal(output.data.preset, "delegate");
  assert.equal(output.data.delegateProvider, "antigravity");
  assert.equal(
    output.data.message,
    "Initialized .harness workspace and applied preset 'delegate'. Attempting delegated prompt authoring with 'antigravity'.",
  );
  assert.ok(output.runtime);
  await output.runtime?.blockUntilExit;
  assert.equal(launchedProvider, "antigravity");

  const manifest = JSON.parse(await fs.readFile(path.join(cwd, ".harness/manifest.json"), "utf8")) as {
    providers: { enabled: string[] };
  };
  assert.deepEqual(manifest.providers.enabled, ["antigravity", "claude", "codex", "copilot"]);
});

test("handleInit rejects delegated init in json mode", async () => {
  const cwd = await mkTmpRepo();

  await assert.rejects(
    () =>
      handleInit(
        {
          force: false,
          delegate: "copilot",
          json: true,
        },
        {
          cwd,
          env: {},
          stdout: () => {},
          stderr: () => {},
          now: () => 0,
          isTty: true,
          isCi: false,
        },
      ),
    /INIT_DELEGATE_JSON_UNSUPPORTED/u,
  );
});

test("handleInit rejects delegated init without an interactive tty", async () => {
  const cwd = await mkTmpRepo();

  await assert.rejects(
    () =>
      handleInit(
        {
          force: false,
          delegate: "copilot",
          json: false,
        },
        {
          cwd,
          env: {},
          stdout: () => {},
          stderr: () => {},
          now: () => 0,
          isTty: false,
          isCi: false,
        },
      ),
    /INIT_DELEGATE_REQUIRES_TTY/u,
  );
});

test("handleInit --u-haul returns non-zero when apply reports errors", async () => {
  const cwd = await mkTmpRepo();

  const output = await handleInit(
    {
      force: false,
      uHaul: true,
    },
    {
      cwd,
      env: {},
      stdout: () => {},
      stderr: () => {},
      now: () => 0,
      isTty: false,
      isCi: false,
    },
    {
      runUHaul: async () => ({
        noOp: false,
        precedence: ["claude", "codex", "copilot"],
        detected: {
          prompt: 1,
          skill: 0,
          mcp: 0,
          subagent: 0,
          hook: 0,
          settings: 0,
          command: 0,
        },
        imported: {
          prompt: 1,
          skill: 0,
          mcp: 0,
          subagent: 0,
          hook: 0,
          settings: 0,
          command: 0,
        },
        autoEnabledProviders: ["claude"],
        deletedLegacyPaths: ["AGENTS.md"],
        precedenceDrops: [],
        collisionRemaps: [],
        apply: {
          operations: 1,
          writtenArtifacts: 0,
          prunedArtifacts: 0,
          diagnostics: 1,
          errorDiagnostics: 1,
        },
      }),
    },
  );

  assert.equal(output.ok, false);
  assert.equal(output.exitCode, 1);
  assert.match(output.data.message, /Import preflight failed/u);
  assert.ok(output.diagnostics.some((diagnostic) => diagnostic.code === "INIT_U_HAUL_APPLY_FAILED"));
});
