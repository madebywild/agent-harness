import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { HarnessEngine } from "../src/engine.js";
import type { PrepareSkillImportResult } from "../src/skills-integration.js";
import { mkTmpRepo } from "./helpers.ts";

function passingAudit() {
  return {
    audited: true as const,
    allowed: true,
    reason: "pass" as const,
    allowUnsafe: false,
    allowUnaudited: false,
    detailsUrl: "https://skills.sh/vercel-labs/agent-skills",
    providers: [
      { provider: "gen" as const, raw: "Safe", outcome: "pass" as const },
      { provider: "socket" as const, raw: "0 alerts", outcome: "pass" as const },
      { provider: "snyk" as const, raw: "Safe", outcome: "pass" as const },
    ],
  };
}

test("engine importSkill writes multi-file skill source, manifest registration, and provenance metadata", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);
  await engine.init();
  await engine.enableProvider("codex");

  const prepared: PrepareSkillImportResult = {
    ok: true,
    files: [
      {
        path: "SKILL.md",
        content: "# web-design-guidelines\n",
        sha256: "a",
        sizeBytes: 24,
      },
      {
        path: "references/checklist.md",
        content: "- Contrast ratio\n",
        sha256: "b",
        sizeBytes: 18,
      },
    ],
    resolvedSource: "https://github.com/vercel-labs/agent-skills.git",
    audit: passingAudit(),
    diagnostics: [],
    rawText: "",
  };

  const result = await engine.importSkill(
    {
      source: "vercel-labs/agent-skills",
      upstreamSkill: "web-design-guidelines",
    },
    {
      prepareImportImpl: async () => prepared,
    },
  );

  assert.equal(result.importedId, "web-design-guidelines");
  assert.equal(result.fileCount, 2);
  assert.equal(result.metadataPath, ".harness/imports/skills/web-design-guidelines.json");

  const manifestText = await fs.readFile(path.join(cwd, ".harness/manifest.json"), "utf8");
  const manifest = JSON.parse(manifestText) as {
    entities: Array<{ type: string; id: string }>;
  };
  assert.ok(
    manifest.entities.some((entity) => entity.type === "skill" && entity.id === "web-design-guidelines"),
    "imported skill entity should be registered in manifest",
  );

  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".harness/src/skills/web-design-guidelines/SKILL.md")));
  await assert.doesNotReject(async () =>
    fs.stat(path.join(cwd, ".harness/src/skills/web-design-guidelines/references/checklist.md")),
  );
  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".harness/imports/skills/web-design-guidelines.json")));

  const metadataText = await fs.readFile(path.join(cwd, ".harness/imports/skills/web-design-guidelines.json"), "utf8");
  const metadata = JSON.parse(metadataText) as {
    id: string;
    source: string;
    upstreamSkill: string;
    files: Array<{ path: string }>;
  };
  assert.equal(metadata.id, "web-design-guidelines");
  assert.equal(metadata.source, "vercel-labs/agent-skills");
  assert.equal(metadata.upstreamSkill, "web-design-guidelines");
  assert.deepEqual(metadata.files.map((file) => file.path).sort(), ["SKILL.md", "references/checklist.md"]);

  const applyResult = await engine.apply();
  assert.equal(
    applyResult.diagnostics.some((diagnostic) => diagnostic.severity === "error"),
    false,
  );
  await assert.doesNotReject(async () => fs.stat(path.join(cwd, ".agents/skills/web-design-guidelines/SKILL.md")));
  await assert.doesNotReject(async () =>
    fs.stat(path.join(cwd, ".agents/skills/web-design-guidelines/references/checklist.md")),
  );
});

test("engine importSkill leaves workspace unchanged when audit or payload validation fails", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);
  await engine.init();

  const manifestBefore = await fs.readFile(path.join(cwd, ".harness/manifest.json"), "utf8");
  const lockBefore = await fs.readFile(path.join(cwd, ".harness/manifest.lock.json"), "utf8");
  const indexBefore = await fs.readFile(path.join(cwd, ".harness/managed-index.json"), "utf8");

  const result = await engine.importSkill(
    {
      source: "vercel-labs/agent-skills",
      upstreamSkill: "web-design-guidelines",
    },
    {
      prepareImportImpl: async () => ({
        ok: false,
        audit: {
          audited: true,
          allowed: false,
          reason: "fail",
          allowUnsafe: false,
          allowUnaudited: false,
          providers: [
            { provider: "gen", raw: "High Risk", outcome: "fail" },
            { provider: "socket", raw: "0 alerts", outcome: "pass" },
            { provider: "snyk", raw: "Med Risk", outcome: "warn" },
          ],
        },
        diagnostics: [
          {
            code: "SKILL_IMPORT_AUDIT_BLOCKED",
            severity: "error",
            message: "blocked by strict policy",
          },
        ],
        rawText: "",
      }),
    },
  );

  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === "SKILL_IMPORT_AUDIT_BLOCKED"));
  assert.equal(result.fileCount, 0);
  assert.equal(result.metadataPath, undefined);

  const manifestAfter = await fs.readFile(path.join(cwd, ".harness/manifest.json"), "utf8");
  const lockAfter = await fs.readFile(path.join(cwd, ".harness/manifest.lock.json"), "utf8");
  const indexAfter = await fs.readFile(path.join(cwd, ".harness/managed-index.json"), "utf8");

  assert.equal(manifestAfter, manifestBefore);
  assert.equal(lockAfter, lockBefore);
  assert.equal(indexAfter, indexBefore);

  await assert.rejects(
    async () => fs.stat(path.join(cwd, ".harness/src/skills/web-design-guidelines/SKILL.md")),
    /ENOENT/u,
  );
  await assert.rejects(
    async () => fs.stat(path.join(cwd, ".harness/imports/skills/web-design-guidelines.json")),
    /ENOENT/u,
  );
});

test("engine importSkill validates upstream skill id even when target id is overridden", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);
  await engine.init();

  let prepareCalled = false;
  await assert.rejects(
    () =>
      engine.importSkill(
        {
          source: "vercel-labs/agent-skills",
          upstreamSkill: "../web-design-guidelines",
          as: "web-design-guidelines",
        },
        {
          prepareImportImpl: async () => {
            prepareCalled = true;
            throw new Error("prepareImportImpl should not be called for invalid upstream skill ids");
          },
        },
      ),
    /Invalid skill id/u,
  );

  assert.equal(prepareCalled, false);
});

test("engine importSkill rejects traversal-like target ids", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);
  await engine.init();

  let prepareCalled = false;
  await assert.rejects(
    () =>
      engine.importSkill(
        {
          source: "vercel-labs/agent-skills",
          upstreamSkill: "web-design-guidelines",
          as: "..",
        },
        {
          prepareImportImpl: async () => {
            prepareCalled = true;
            throw new Error("prepareImportImpl should not be called for invalid target ids");
          },
        },
      ),
    /Invalid skill id/u,
  );

  assert.equal(prepareCalled, false);
});

test("engine importSkill collision result omits metadataPath when nothing is written", async () => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);
  await engine.init();

  await engine.addSkill("web-design-guidelines");

  const result = await engine.importSkill({
    source: "vercel-labs/agent-skills",
    upstreamSkill: "web-design-guidelines",
  });

  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === "SKILL_IMPORT_COLLISION"));
  assert.equal(result.metadataPath, undefined);
});

test("replacement preflights files and retains target, overrides and executability", async (t) => {
  const cwd = await mkTmpRepo();
  const engine = new HarnessEngine(cwd);
  await engine.init();
  await engine.addSkill("lookup", { target: "apps/site" });
  const dir = path.join(cwd, ".harness/src/skills/lookup");
  const sidecar = path.join(dir, "OVERRIDES.claude.yaml");
  await fs.writeFile(sidecar, "version: 1\nenabled: false\n");
  const manifestFile = path.join(cwd, ".harness/manifest.json");
  const originalManifest = JSON.parse(await fs.readFile(manifestFile, "utf8"));
  const privateDir = path.join(dir, "local");
  const privateOverride = path.join(privateDir, "policy.yaml");
  await fs.mkdir(privateDir, { mode: 0o700 });
  await fs.rename(path.join(dir, "OVERRIDES.codex.yaml"), privateOverride);
  originalManifest.entities[0].overrides.codex = ".harness/src/skills/lookup/local/policy.yaml";
  await fs.writeFile(manifestFile, JSON.stringify(originalManifest));
  await fs.chmod(privateOverride, 0o600);
  await fs.chmod(dir, 0o700);
  const before = await fs.readFile(path.join(dir, "SKILL.md"));
  const file = (name: string) => ({ path: name, content: "sample", sha256: "", sizeBytes: 6, mode: 0o755 });
  const replace = (names: string[]) =>
    engine.importSkill(
      { source: "fixture", upstreamSkill: "lookup", replace: true },
      {
        prepareImportImpl: async () => ({
          ok: true,
          files: names.map(file),
          audit: passingAudit(),
          diagnostics: [],
          rawText: "",
        }),
      },
    );
  for (const reserved of [
    "OVERRIDES.claude.yaml",
    "OVERRIDES.claude.yaml/nested",
    "overrides.Claude.yaml",
    "LOCAL",
    "local/POLICY.yaml/asset",
    "LOCAL/sibling.md",
  ]) {
    await assert.rejects(replace(["SKILL.md", reserved]), /SKILL_IMPORT_RESERVED_PATH/u);
  }
  await assert.rejects(replace(["SKILL.md", "file", "file/nested"]));
  assert.deepEqual(await fs.readFile(path.join(dir, "SKILL.md")), before);
  const provenance = path.join(cwd, ".harness/imports/skills/lookup.json");
  const snapshots = [
    manifestFile,
    path.join(cwd, ".harness/manifest.lock.json"),
    path.join(cwd, ".harness/managed-index.json"),
  ];
  const beforeMetadata = await Promise.all(snapshots.map((file) => fs.readFile(file)));
  const rename = fs.rename.bind(fs);
  const failure = t.mock.method(fs, "rename", async (from, dest) => {
    if (dest === provenance && String(from).endsWith(".tmp")) throw new Error("provenance write failed");
    return rename(from, dest);
  });
  await assert.rejects(replace(["SKILL.md", "check.sh"]), /provenance write failed/u);
  failure.mock.restore();
  assert.deepEqual(await Promise.all(snapshots.map((file) => fs.readFile(file))), beforeMetadata);
  assert.deepEqual(await fs.readFile(path.join(dir, "SKILL.md")), before);
  await assert.rejects(fs.stat(provenance), { code: "ENOENT" });
  const mask = process.umask(0o077);
  try {
    await replace(["SKILL.md", "check.sh"]);
    assert.equal((await fs.stat(path.join(dir, "check.sh"))).mode & 0o111, 0o111);
  } finally {
    process.umask(mask);
  }
  await replace(["SKILL.md", "check.sh"]);
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(privateDir)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(privateOverride)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(dir, "check.sh"))).mode & 0o111, 0o111);
  assert.equal(await fs.readFile(sidecar, "utf8"), "version: 1\nenabled: false\n");
  const manifest = JSON.parse(await fs.readFile(path.join(cwd, ".harness/manifest.json"), "utf8"));
  assert.equal(manifest.entities[0].target, "apps/site");
});
