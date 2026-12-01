import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { HarnessEngine } from "../src/engine.ts";
import { mkTmpRepo } from "./helpers.ts";

const execFileAsync = promisify(execFile);

async function readJson<T>(cwd: string, relativePath: string): Promise<T> {
  const text = await fs.readFile(path.join(cwd, relativePath), "utf8");
  return JSON.parse(text) as T;
}

async function writeJson(cwd: string, relativePath: string, value: unknown): Promise<void> {
  await fs.writeFile(path.join(cwd, relativePath), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

test("doctor reports a healthy current workspace", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();

  const doctor = await engine.doctor();
  assert.equal(doctor.healthy, true);
  assert.equal(doctor.diagnostics.length, 0);
  assert.ok(doctor.files.some((file) => file.code === "MANIFEST_VERSION_CURRENT"));
});

test("doctor surfaces outdated override sidecars with provider context", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();
  await engine.addPromptSection("system");

  await fs.writeFile(
    path.join(cwd, ".harness/src/prompt-sections/system/OVERRIDES.codex.yaml"),
    "version: 0\nenabled: true\n",
    "utf8",
  );

  const doctor = await engine.doctor();
  const override = doctor.files.find(
    (file) => file.path === ".harness/src/prompt-sections/system/OVERRIDES.codex.yaml",
  );

  assert.ok(override);
  assert.equal(override?.provider, "codex");
  assert.equal(override?.status, "outdated");
  assert.equal(override?.code, "OVERRIDE_VERSION_OUTDATED");
});

test("non-current workspace blocks plan/apply/validate and mutating commands", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();
  await engine.addPromptSection("system");

  const manifest = await readJson<Record<string, unknown>>(cwd, ".harness/manifest.json");
  manifest.version = 0;
  await writeJson(cwd, ".harness/manifest.json", manifest);

  const plan = await engine.plan();
  assert.ok(plan.diagnostics.some((diagnostic) => diagnostic.code === "MANIFEST_VERSION_OUTDATED"));

  const validation = await engine.validate();
  assert.equal(validation.valid, false);
  assert.ok(validation.diagnostics.some((diagnostic) => diagnostic.code === "MANIFEST_VERSION_OUTDATED"));

  const apply = await engine.apply();
  assert.ok(apply.diagnostics.some((diagnostic) => diagnostic.code === "MANIFEST_VERSION_OUTDATED"));
  assert.equal(apply.writtenArtifacts.length, 0);

  await assert.rejects(async () => engine.addSkill("blocked"), /MANIFEST_VERSION_OUTDATED/u);
});

test("legacy 'prompt' entity surfaces PROMPT_ENTITY_REMOVED, not a raw schema error", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();
  await engine.addPromptSection("system");

  // Simulate a pre-refactor workspace: an entity whose type is the removed 'prompt'.
  const manifest = await readJson<{ entities: Array<Record<string, unknown>> }>(cwd, ".harness/manifest.json");
  const entity = manifest.entities.find((e) => e.type === "prompt_section");
  assert.ok(entity, "expected a prompt_section entity to mutate");
  entity.type = "prompt";
  await writeJson(cwd, ".harness/manifest.json", manifest);

  const hasFriendly = (diagnostics: Array<{ code: string }>) =>
    diagnostics.some((d) => d.code === "PROMPT_ENTITY_REMOVED");
  const hasRaw = (diagnostics: Array<{ code: string }>) => diagnostics.some((d) => d.code === "MANIFEST_INVALID");

  const plan = await engine.plan();
  assert.ok(hasFriendly(plan.diagnostics), "plan should surface PROMPT_ENTITY_REMOVED");
  assert.ok(!hasRaw(plan.diagnostics), "plan should not leak the raw MANIFEST_INVALID error");

  const validation = await engine.validate();
  assert.equal(validation.valid, false);
  assert.ok(hasFriendly(validation.diagnostics), "validate should surface PROMPT_ENTITY_REMOVED");

  const apply = await engine.apply();
  assert.ok(hasFriendly(apply.diagnostics), "apply should surface PROMPT_ENTITY_REMOVED");
  assert.equal(apply.writtenArtifacts.length, 0);

  const doctor = await engine.doctor();
  const manifestFile = doctor.files.find((file) => file.path === ".harness/manifest.json");
  assert.equal(manifestFile?.code, "PROMPT_ENTITY_REMOVED");
});

test("doctor flags mixed-version state as migration incomplete", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();

  await engine.addSkill("mixed");
  await fs.writeFile(path.join(cwd, ".harness/src/skills/mixed/OVERRIDES.codex.yaml"), "version: 0\n");

  const doctor = await engine.doctor();
  assert.ok(doctor.diagnostics.some((diagnostic) => diagnostic.code === "MIGRATION_INCOMPLETE"));
});

test("migrate --dry-run reports actions without writing files", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();
  await engine.addPromptSection("system");

  const manifest = await readJson<Record<string, unknown>>(cwd, ".harness/manifest.json");
  manifest.version = 0;
  await writeJson(cwd, ".harness/manifest.json", manifest);

  const beforeManifest = await fs.readFile(path.join(cwd, ".harness/manifest.json"), "utf8");

  const migrated = await engine.migrate({ to: "latest", dryRun: true });
  assert.equal(migrated.success, true);
  assert.ok(migrated.actions.some((action) => action.action === "rewrite" || action.action === "migrate"));

  const afterManifest = await fs.readFile(path.join(cwd, ".harness/manifest.json"), "utf8");
  assert.equal(afterManifest, beforeManifest);
});

test("migrate creates backups and upgrades outdated manifest", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();
  await engine.addPromptSection("system");

  const manifest = await readJson<Record<string, unknown>>(cwd, ".harness/manifest.json");
  manifest.version = 0;
  await writeJson(cwd, ".harness/manifest.json", manifest);

  const migrated = await engine.migrate({ to: "latest" });
  assert.equal(migrated.success, true);
  assert.ok(migrated.backupRoot);

  const manifestAfter = await readJson<{ version: number }>(cwd, ".harness/manifest.json");
  assert.equal(manifestAfter.version, 1);

  const backupManifest = await readJson<{ version: number }>(
    "/",
    path.join(migrated.backupRoot as string, ".harness/manifest.json"),
  );
  assert.equal(backupManifest.version, 0);
});

test("migrate recovers only previously applied paths from the old lock", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();
  await engine.addPromptSection("system");
  await engine.enableProvider("codex");

  const applied = await engine.apply();
  assert.equal(
    applied.diagnostics.some((diagnostic) => diagnostic.severity === "error"),
    false,
  );

  const manifest = await readJson<Record<string, unknown>>(cwd, ".harness/manifest.json");
  manifest.version = 0;
  await writeJson(cwd, ".harness/manifest.json", manifest);

  const lock = await readJson<Record<string, unknown>>(cwd, ".harness/manifest.lock.json");
  lock.version = 0;
  lock.outputs = (lock.outputs as Array<{ providers: string[] }>).map(({ providers, ...row }) => ({
    ...row,
    provider: providers[0],
  }));
  await writeJson(cwd, ".harness/manifest.lock.json", lock);

  await writeJson(cwd, ".harness/managed-index.json", {
    version: 0,
    managedSourcePaths: [],
    managedOutputPaths: [],
  });

  const migrated = await engine.migrate({ to: "latest" });
  assert.equal(migrated.success, true);

  const managedIndex = await readJson<{ version: number; managedOutputPaths: string[] }>(
    cwd,
    ".harness/managed-index.json",
  );
  assert.equal(managedIndex.version, 1);
  assert.ok(managedIndex.managedOutputPaths.includes("AGENTS.md"));

  const applyAfter = await engine.apply();
  assert.equal(
    applyAfter.diagnostics.some((diagnostic) => diagnostic.code === "OUTPUT_COLLISION_UNMANAGED"),
    false,
  );
});

test("lock migration can retry failed index publication", async (t) => {
  const root = await mkTmpRepo();
  const engine = new HarnessEngine(root);
  await engine.init();
  const lockPath = ".harness/manifest.lock.json";
  const indexPath = ".harness/managed-index.json";
  const lock = await readJson<Record<string, unknown>>(root, lockPath);
  await writeJson(root, lockPath, { ...lock, version: 1 });
  await writeJson(root, indexPath, { version: 1, managedOutputPaths: ["unowned.md"], managedSourcePaths: [] });
  const rename = fs.rename.bind(fs);
  const fail = t.mock.method(fs, "rename", async (from, dest) => {
    if (dest === path.join(root, indexPath)) throw new Error("index publication failed");
    return rename(from, dest);
  });
  await assert.rejects(engine.migrate(), /index publication failed/u);
  fail.mock.restore();
  assert.equal((await readJson<typeof lock>(root, lockPath)).version, 1);
  assert.equal((await engine.migrate()).success, true);
  assert.deepEqual((await readJson<{ managedOutputPaths: string[] }>(root, indexPath)).managedOutputPaths, []);
});

test("migration upgrades a mixed lock and behavior map while preserving YAML comments", async () => {
  const root = await mkTmpRepo();
  const engine = new HarnessEngine(root);
  await engine.init();
  const lockPath = ".harness/manifest.lock.json";
  const lock = await readJson<Record<string, unknown>>(root, lockPath);
  await writeJson(root, lockPath, { ...lock, version: 1 });
  const mapPath = path.join(root, ".harness/behavior.map.yaml");
  const source = "# Team rules\nversion: 0 # schema version\nkeys: {}\n";
  await fs.writeFile(mapPath, source);
  const preview = await engine.migrate({ dryRun: true });
  assert.ok(preview.actions.some((action) => action.kind === "behavior-map" && action.action === "migrate"));
  assert.equal(await fs.readFile(mapPath, "utf8"), source);
  assert.equal((await engine.migrate()).success, true);
  assert.equal(await fs.readFile(mapPath, "utf8"), source.replace("version: 0", "version: 1"));
  assert.equal((await engine.doctor()).healthy, true);
});

test("lock migration preserves a converted prompt's metadata and the user's file permissions", async () => {
  const root = await mkTmpRepo();
  const engine = new HarnessEngine(root);
  await engine.init();
  await engine.addPromptSection("system");
  await engine.enableProvider("codex");
  await engine.apply();
  const lockPath = ".harness/manifest.lock.json";
  const lock = await readJson<Record<string, unknown>>(root, lockPath);
  const [entity] = lock.entities as Array<Record<string, unknown>>;
  const [output] = lock.outputs as Array<Record<string, unknown>>;
  assert.ok(entity && output);
  const { providers: _providers, ...outputFields } = output;
  await writeJson(root, lockPath, {
    ...lock,
    version: 1,
    entities: [{ ...entity, type: "prompt" }],
    outputs: [{ ...outputFields, provider: "codex" }],
  });
  const absolute = path.join(root, lockPath);
  await fs.chmod(absolute, 0o600);
  const migrated = await engine.migrate();
  assert.equal(migrated.success, true, JSON.stringify(migrated.diagnostics));
  assert.equal((await fs.stat(absolute)).mode & 0o777, 0o600);
  assert.deepEqual((await readJson<typeof lock>(root, lockPath)).entities, [entity]);
});

test("migrate refuses to downgrade newer workspace files", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();

  const manifest = await readJson<Record<string, unknown>>(cwd, ".harness/manifest.json");
  manifest.version = 2;
  await writeJson(cwd, ".harness/manifest.json", manifest);

  const before = await fs.readFile(path.join(cwd, ".harness/manifest.json"), "utf8");

  const migrated = await engine.migrate({ to: "latest" });
  assert.equal(migrated.success, false);
  assert.ok(migrated.diagnostics.some((diagnostic) => diagnostic.code === "MIGRATION_DOWNGRADE_UNSUPPORTED"));

  const after = await fs.readFile(path.join(cwd, ".harness/manifest.json"), "utf8");
  assert.equal(after, before);
});

test("init --force does not mutate newer workspace schemas", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);

  await engine.init();

  const manifest = await readJson<Record<string, unknown>>(cwd, ".harness/manifest.json");
  manifest.version = 2;
  await writeJson(cwd, ".harness/manifest.json", manifest);

  const before = await fs.readFile(path.join(cwd, ".harness/manifest.json"), "utf8");

  await assert.rejects(async () => engine.init({ force: true }), /MANIFEST_VERSION_NEWER_THAN_CLI/u);

  const after = await fs.readFile(path.join(cwd, ".harness/manifest.json"), "utf8");
  assert.equal(after, before);
});

test("default CLI command reports missing workspace before version diagnostics", async () => {
  const cwd = await mkTmpRepo();

  await assert.rejects(
    async () =>
      execFileAsync("pnpm", ["exec", "tsx", "src/cli.ts", "--cwd", cwd], {
        cwd: process.cwd(),
      }),
    (error) => {
      if (!error || typeof error !== "object") {
        return false;
      }

      const stdout = "stdout" in error ? String(error.stdout ?? "") : "";
      assert.match(stdout, /WORKSPACE_NOT_INITIALIZED/u);
      assert.match(stdout, /harness init/u);
      assert.doesNotMatch(stdout, /WORKSPACE_VERSION_BLOCKED/u);
      return true;
    },
  );
});

test("cli --version prints package version", async () => {
  const packageJson = await readJson<{ version: string }>(process.cwd(), "package.json");
  const { stdout } = await execFileAsync("pnpm", ["exec", "tsx", "src/cli.ts", "--version"], {
    cwd: process.cwd(),
  });

  assert.equal(stdout.trim(), packageJson.version);
});

test("cli remove deletes source by default to avoid unregistered-source diagnostics", async () => {
  const cwd = await mkTmpRepo();

  const runCli = async (...args: string[]): Promise<void> => {
    await execFileAsync("pnpm", ["exec", "tsx", "src/cli.ts", "--cwd", cwd, ...args], {
      cwd: process.cwd(),
    });
  };

  await runCli("init");
  await runCli("provider", "enable", "codex");
  await runCli("add", "skill", "temp-skill");
  await runCli("apply");
  await runCli("remove", "skill", "temp-skill");
  await runCli("apply");
  await runCli("validate");

  await assert.rejects(async () => fs.stat(path.join(cwd, ".harness/src/skills/temp-skill/SKILL.md")));
  await assert.rejects(async () => fs.stat(path.join(cwd, ".agents/skills/temp-skill/SKILL.md")));
});
