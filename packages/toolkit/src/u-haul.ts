import { execFile as nodeExecFile } from "node:child_process";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import * as TOML from "@iarna/toml";
import { providerIdSchema } from "@madebywild/agent-harness-manifest";
import { parseCanonicalCommandDocument } from "./commands.js";
import {
  addCommandEntity,
  addHookEntity,
  addMcpEntity,
  addPromptSectionEntity,
  addSettingsEntity,
  addSkillEntity,
  addSubagentEntity,
} from "./engine/entities.js";
import { isSkillOverrideFile, validateEntityId } from "./engine/utils.js";
import { HarnessEngine } from "./engine.js";
import { parseFrontmatter } from "./frontmatter.js";
import { parseCanonicalHookDocument } from "./hooks.js";
import { defaultPromptSectionOverridePath, defaultSubagentOverridePath } from "./paths.js";
import { getHookEventCapability, nativeToCanonicalHookEvent } from "./provider-adapters/hook-capabilities.js";
import { codexAgentOptions, renderSubagentMarkdown } from "./provider-adapters/subagents.js";
import { listFilesRecursively } from "./repository.js";
import type {
  ApplyResult,
  CanonicalHookEvent,
  CanonicalSubagent,
  CliEntityType,
  ProviderId,
  ProviderOverride,
} from "./types.js";
import {
  deepEqual,
  ensureParentDir,
  exists,
  isNotFoundError,
  isTextFile,
  normalizeRelativePath,
  parseJsonAsRecord,
  parseTomlAsRecord,
  readOutput,
  sha256,
  withSingleTrailingNewline,
  workspacePathStat,
} from "./utils.js";

const execFileAsync = promisify(nodeExecFile);

const DEFAULT_EXEC_FILE_RUNNER: ExecFileRunner = async (file, args, options) => {
  const result = await execFileAsync(file, args, options);
  return {
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
};

export const U_HAUL_DEFAULT_PRECEDENCE = [
  "claude",
  "codex",
  "copilot",
  "antigravity",
] as const satisfies readonly ProviderId[];

const U_HAUL_TYPE_ORDER: readonly CliEntityType[] = [
  "prompt-section",
  "skill",
  "mcp",
  "subagent",
  "hook",
  "settings",
  "command",
];

export interface LegacyAssetsDetection {
  hasLegacyAssets: boolean;
  providers: ProviderId[];
  paths: string[];
}

export type UHaulEntityCounts = Record<CliEntityType, number>;

export interface UHaulPrecedenceDrop {
  entityType: CliEntityType;
  id: string;
  keptProvider: ProviderId;
  droppedProvider: ProviderId;
  keptSourcePath: string;
  droppedSourcePath: string;
  reason: "conflict" | "duplicate";
}

export interface UHaulCollisionRemap {
  entityType: CliEntityType;
  provider: ProviderId;
  fromId: string;
  toId: string;
}

export interface UHaulApplySummary {
  operations: number;
  writtenArtifacts: number;
  prunedArtifacts: number;
  diagnostics: number;
  errorDiagnostics: number;
}

export interface UHaulSummary {
  diagnostics?: ApplyResult["diagnostics"];
  noOp: boolean;
  precedence: ProviderId[];
  detected: UHaulEntityCounts;
  imported: UHaulEntityCounts;
  autoEnabledProviders: ProviderId[];
  deletedLegacyPaths: string[];
  precedenceDrops: UHaulPrecedenceDrop[];
  collisionRemaps: UHaulCollisionRemap[];
  apply: UHaulApplySummary;
}

export interface UHaulRunInput {
  cwd: string;
  force: boolean;
  precedencePrimary?: ProviderId;
}

export interface UHaulRunDependencies {
  execFile?: ExecFileRunner;
}

type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  },
) => Promise<{ stdout: string; stderr: string }>;

interface CandidateBase {
  type: CliEntityType;
  provider: ProviderId;
  id: string;
  sourcePath: string;
  compareValue: unknown;
  fixedId?: boolean;
}

interface PromptCandidate extends CandidateBase {
  type: "prompt-section";
  sourceText: string;
  fixedId: true;
}

interface SkillCandidate extends CandidateBase {
  type: "skill";
  files: Array<{ path: string; content: string; mode?: number; encoding?: "utf8" | "base64" }>;
}

interface MappedMcpCandidate extends CandidateBase {
  type: "mcp";
  sourceJson: Record<string, unknown>;
}

interface SubagentCandidate extends CandidateBase {
  overridesByProvider: Partial<Record<ProviderId, Pick<ProviderOverride, "options" | "targetPath">>>;
  type: "subagent";
  sourceText: string;
}

interface HookCandidate extends CandidateBase {
  type: "hook";
  sourceJson: Record<string, unknown>;
}

interface SettingsCandidate extends CandidateBase {
  type: "settings";
  sourcePayload: Record<string, unknown>;
  id: ProviderId;
  fixedId: true;
}

interface CommandCandidate extends CandidateBase {
  type: "command";
  sourceText: string;
}

type UHaulCandidate =
  | PromptCandidate
  | SkillCandidate
  | MappedMcpCandidate
  | SubagentCandidate
  | HookCandidate
  | SettingsCandidate
  | CommandCandidate;

type SelectedCandidate = UHaulCandidate & { assignedId: string };

interface CandidateCollection {
  sharedProvider: "antigravity" | "codex";
  cwd: string;
  candidates: UHaulCandidate[];
  deletionPaths: Set<string>;
  fingerprints: Map<string, string>;
  parseErrors: string[];
}

interface UHaulPlan {
  selectedCandidates: SelectedCandidate[];
  detected: UHaulEntityCounts;
  imported: UHaulEntityCounts;
  deletionPaths: string[];
  fingerprints: ReadonlyMap<string, string>;
  autoEnabledProviders: ProviderId[];
  precedenceDrops: UHaulPrecedenceDrop[];
  collisionRemaps: UHaulCollisionRemap[];
  parseErrors: string[];
}

interface ParsedSubagentDocument {
  canonical: CanonicalSubagent;
  sourceText: string;
}

export function resolveUHaulPrecedence(primary?: ProviderId): ProviderId[] {
  if (!primary) {
    return [...U_HAUL_DEFAULT_PRECEDENCE];
  }

  const fallback = U_HAUL_DEFAULT_PRECEDENCE.filter((provider) => provider !== primary);
  return [primary, ...fallback];
}

export async function detectLegacyAssets(cwd: string): Promise<LegacyAssetsDetection> {
  const detectedPaths = new Set<string>();
  const providers = new Set<ProviderId>();

  const mark = (provider: ProviderId, legacyPath: string): void => {
    detectedPaths.add(legacyPath);
    providers.add(provider);
  };

  const sharedProvider = await chooseSharedProvider(cwd);
  const legacyChecks: Array<{ provider: ProviderId; legacyPath: string; check: Promise<boolean> }> = [
    {
      provider: sharedProvider,
      legacyPath: ".agents/skills",
      check: directoryHasMatchingFiles(cwd, ".agents/skills", (_, file) => file.endsWith("/SKILL.md")),
    },
    {
      provider: "codex",
      legacyPath: ".codex/agents",
      check: directoryHasMatchingFiles(cwd, ".codex/agents", (_, file) => file.endsWith(".toml")),
    },
    ...[
      "GEMINI.md",
      ".agents/GEMINI.md",
      ".agents/hooks.json",
      ".agents/mcp_config.json",
      ".gemini/config.json",
      ".agents/agents",
    ].map((legacyPath) => ({
      provider: "antigravity" as const,
      legacyPath,
      check: pathExists(cwd, legacyPath),
    })),
    { provider: sharedProvider, legacyPath: "AGENTS.md", check: pathExists(cwd, "AGENTS.md") },
    { provider: "claude", legacyPath: "CLAUDE.md", check: pathExists(cwd, "CLAUDE.md") },
    {
      provider: "copilot",
      legacyPath: ".github/copilot-instructions.md",
      check: pathExists(cwd, ".github/copilot-instructions.md"),
    },
    {
      provider: "codex",
      legacyPath: ".codex/skills",
      check: directoryHasMatchingFiles(cwd, ".codex/skills", (_base, relative) => relative.endsWith("/SKILL.md")),
    },
    {
      provider: "claude",
      legacyPath: ".claude/skills",
      check: directoryHasMatchingFiles(cwd, ".claude/skills", (_base, relative) => relative.endsWith("/SKILL.md")),
    },
    {
      provider: "copilot",
      legacyPath: ".github/skills",
      check: directoryHasMatchingFiles(cwd, ".github/skills", (_base, relative) => relative.endsWith("/SKILL.md")),
    },
    { provider: "codex", legacyPath: ".codex/config.toml", check: pathExists(cwd, ".codex/config.toml") },
    { provider: "codex", legacyPath: ".codex/hooks.json", check: pathExists(cwd, ".codex/hooks.json") },
    { provider: "claude", legacyPath: ".mcp.json", check: pathExists(cwd, ".mcp.json") },
    { provider: "copilot", legacyPath: ".vscode/mcp.json", check: pathExists(cwd, ".vscode/mcp.json") },
    {
      provider: "claude",
      legacyPath: ".claude/agents",
      check: directoryHasMatchingFiles(cwd, ".claude/agents", (base, relative) => {
        const absolute = path.join(base, relative);
        return relative.endsWith(".md") && path.dirname(absolute) === base;
      }),
    },
    {
      provider: "copilot",
      legacyPath: ".github/agents",
      check: directoryHasMatchingFiles(cwd, ".github/agents", (base, relative) => {
        const absolute = path.join(base, relative);
        return relative.endsWith(".agent.md") && path.dirname(absolute) === base;
      }),
    },
    { provider: "claude", legacyPath: ".claude/settings.json", check: pathExists(cwd, ".claude/settings.json") },
    {
      provider: "copilot",
      legacyPath: ".github/hooks/harness.generated.json",
      check: pathExists(cwd, ".github/hooks/harness.generated.json"),
    },
    { provider: "copilot", legacyPath: ".vscode/settings.json", check: pathExists(cwd, ".vscode/settings.json") },
    {
      provider: "claude",
      legacyPath: ".claude/commands",
      check: directoryHasMatchingFiles(cwd, ".claude/commands", (base, relative) => {
        const absolute = path.join(base, relative);
        return relative.endsWith(".md") && path.dirname(absolute) === base;
      }),
    },
    {
      provider: "copilot",
      legacyPath: ".github/prompts",
      check: directoryHasMatchingFiles(cwd, ".github/prompts", (base, relative) => {
        const absolute = path.join(base, relative);
        return relative.endsWith(".prompt.md") && path.dirname(absolute) === base;
      }),
    },
  ];

  const results = await Promise.all(legacyChecks.map((entry) => entry.check));
  for (let i = 0; i < legacyChecks.length; i++) {
    if (results[i]) {
      const entry = legacyChecks[i];
      if (entry) mark(entry.provider, entry.legacyPath);
    }
  }

  const orderedProviders = U_HAUL_DEFAULT_PRECEDENCE.filter((provider) => providers.has(provider));

  return {
    hasLegacyAssets: detectedPaths.size > 0,
    providers: orderedProviders,
    paths: [...detectedPaths].sort((left, right) => left.localeCompare(right)),
  };
}

export async function runUHaulInitFlow(
  input: UHaulRunInput,
  dependencies?: UHaulRunDependencies,
): Promise<UHaulSummary> {
  const precedence = resolveUHaulPrecedence(input.precedencePrimary);
  const plan = await buildUHaulPlan(input.cwd, precedence);

  if (plan.parseErrors.length > 0) {
    throw new Error(`U_HAUL_PARSE_FAILED:\n${plan.parseErrors.join("\n")}`);
  }

  if (plan.deletionPaths.length > 0) {
    await assertGitSafetyGate(input.cwd, dependencies?.execFile ?? DEFAULT_EXEC_FILE_RUNNER);
  }

  const targetWorkspace = path.join(input.cwd, ".harness");
  const workspaceStat = await fs.lstat(targetWorkspace, { bigint: true }).catch((error: unknown) => {
    if (isNotFoundError(error)) return undefined;
    throw error;
  });
  if (workspaceStat && !workspaceStat.isDirectory()) throw new Error("Existing .harness must be a regular directory");
  if (workspaceStat && !input.force)
    throw new Error("Harness workspace already exists at '.harness'. Use --force to overwrite.");
  const scratch = await fs.mkdtemp(path.join(input.cwd, ".harness-import-"));
  const backup = path.join(scratch, "originals");
  const moved: string[] = [];
  const published: string[] = [];
  const publishedHashes = new Map<string, string>();
  let preserveScratch = false;
  let workspaceMoved = false;
  let applyResult: ApplyResult;
  try {
    await fs.writeFile(path.join(scratch, ".gitignore"), "*\n");
    const engine = new HarnessEngine(scratch);
    await engine.init();
    // Canonical copies may contain values that were readable only through a private parent directory.
    await fs.chmod(path.join(scratch, ".harness"), workspaceStat ? Number(workspaceStat.mode & 0o777n) : 0o700);
    const env = await readOutput(input.cwd, ".env.harness");
    if (env) await fs.writeFile(path.join(scratch, ".env.harness"), env, { mode: 0o600 });
    for (const candidate of plan.selectedCandidates) await importCandidate(scratch, candidate);
    for (const provider of plan.autoEnabledProviders) await engine.enableProvider(provider);
    applyResult = await engine.apply();
    applyResult.diagnostics = applyResult.diagnostics.map((d) =>
      d.code === "SUBAGENT_OPTIONS_UNKNOWN" ? { ...d, severity: "error" } : d,
    );
    if (!applyResult.diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
      for (const candidate of plan.selectedCandidates) {
        if (candidate.type !== "command") continue;
        const artifact = applyResult.nextLock.outputs.find(
          (output) =>
            output.providers.includes(candidate.provider) && output.ownerEntityIds.includes(candidate.assignedId),
        );
        if (!artifact) throw new Error("Missing rendered command for " + candidate.sourcePath);
        const generated = parseFrontmatter(await fs.readFile(path.join(scratch, artifact.path), "utf8")).data;
        const missing = Object.keys(parseFrontmatter(candidate.sourceText).data).filter(
          (key) => !Object.hasOwn(generated, key),
        );
        if (missing.length)
          applyResult.diagnostics.push({
            code: "U_HAUL_COMMAND_FIELDS_UNSUPPORTED",
            severity: "error",
            path: candidate.sourcePath,
            message: "Unsupported command fields: " + missing.join(", "),
          });
      }
    }

    const imported = new Set(plan.deletionPaths);
    for (const output of applyResult.writtenArtifacts) {
      if (imported.has(output)) continue;
      let message: string;
      try {
        if (!(await workspacePathStat(input.cwd, output))) continue;
        message = `Import would replace an unmanaged path at ${output}`;
      } catch (error) {
        // A non-directory ancestor or a symlink also occupies the destination.
        if (!isBlockedWorkspacePath(error)) throw error;
        message = error.message;
      }
      applyResult.diagnostics.push({ code: "OUTPUT_COLLISION_UNMANAGED", severity: "error", path: output, message });
    }
    const errors = applyResult.diagnostics.filter((d) => d.severity === "error");
    if (errors.length)
      return {
        noOp: false,
        precedence,
        detected: plan.detected,
        imported: emptyCounts(),
        autoEnabledProviders: [],
        deletedLegacyPaths: [],
        precedenceDrops: plan.precedenceDrops,
        collisionRemaps: plan.collisionRemaps,
        apply: { ...summarizeApplyResult(applyResult), writtenArtifacts: 0, prunedArtifacts: 0 },
        diagnostics: errors,
      };

    for (const output of applyResult.nextLock.outputs) publishedHashes.set(output.path, output.contentSha256);
    for (const file of plan.deletionPaths) {
      const current = await readOutput(input.cwd, file);
      if (!current || (await nativeFingerprint(input.cwd, file, current)) !== plan.fingerprints.get(file)) {
        throw new Error("Import source changed during planning: " + file);
      }
      const saved = path.join(backup, file);
      await ensureParentDir(saved);
      await fs.rename(path.join(input.cwd, file), saved);
      moved.push(file);
      const captured = await readOutput(backup, file);
      if (!captured || (await nativeFingerprint(backup, file, captured)) !== plan.fingerprints.get(file))
        throw new Error("Import source changed during publication: " + file);
    }
    if (workspaceStat) {
      const current = await fs.lstat(targetWorkspace, { bigint: true });
      if (current.ino !== workspaceStat.ino || current.dev !== workspaceStat.dev)
        throw new Error("Workspace changed during import");
      await fs.mkdir(backup, { recursive: true });
      await fs.rename(targetWorkspace, path.join(backup, ".harness"));
      workspaceMoved = true;
    }
    for (const file of applyResult.writtenArtifacts) {
      const dest = path.join(input.cwd, file);
      if (await workspacePathStat(input.cwd, file)) throw new Error("OUTPUT_COLLISION_UNMANAGED: " + file);
      await ensureParentDir(dest);
      const staged = path.join(scratch, file);
      if (imported.has(file)) await fs.chmod(staged, (await fs.stat(path.join(backup, file))).mode & 0o777);
      await fs.link(staged, dest);
      published.push(file);
    }
    if (moved.length || workspaceMoved) {
      const saved = path.join(scratch, ".harness", ".backup", "import");
      await fs.mkdir(path.dirname(saved), { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(path.dirname(saved), ".gitignore"), "*\n");
      await fs.rename(backup, saved);
      try {
        await fs.rename(path.join(scratch, ".harness"), targetWorkspace);
      } catch (error) {
        await fs.rename(saved, backup);
        throw error;
      }
    } else {
      await fs.rename(path.join(scratch, ".harness"), targetWorkspace);
    }
  } catch (error) {
    preserveScratch = true;
    const conflicts: string[] = [];
    for (const file of published.reverse()) {
      try {
        const current = await readOutput(input.cwd, file);
        if (!current) continue;
        const dest = path.join(input.cwd, file);
        const [live, staged] = await Promise.all([
          fs.lstat(dest, { bigint: true }),
          fs.stat(path.join(scratch, file), { bigint: true }),
        ]);
        if (live.dev !== staged.dev || live.ino !== staged.ino || sha256(current) !== publishedHashes.get(file))
          throw new Error("Published file changed");
        await fs.unlink(dest);
      } catch {
        conflicts.push(file);
      }
    }
    if (workspaceMoved) {
      try {
        if (await exists(targetWorkspace)) throw new Error("Workspace replaced");
        await fs.rename(path.join(backup, ".harness"), targetWorkspace);
      } catch {
        conflicts.push(".harness");
      }
    }
    for (const file of moved.reverse()) {
      try {
        // Exclusive restoration protects files created by another writer during rollback.
        await readOutput(input.cwd, file);
        await fs.link(path.join(backup, file), path.join(input.cwd, file));
      } catch {
        conflicts.push(file);
      }
    }
    if (conflicts.length)
      throw new Error(
        "Import failed and rollback could not restore " +
          [...new Set(conflicts)].join(", ") +
          ". Recovery copies are in " +
          scratch,
        { cause: error },
      );
    preserveScratch = false;
    throw error;
  } finally {
    if (!preserveScratch) await fs.rm(scratch, { recursive: true, force: true });
  }

  return {
    noOp: sumCounts(plan.detected) === 0,
    precedence,
    detected: plan.detected,
    imported: plan.imported,
    autoEnabledProviders: plan.autoEnabledProviders,
    deletedLegacyPaths: plan.deletionPaths,
    precedenceDrops: plan.precedenceDrops,
    collisionRemaps: plan.collisionRemaps,
    apply: summarizeApplyResult(applyResult),
  };
}

async function chooseSharedProvider(cwd: string, primary?: ProviderId): Promise<"codex" | "antigravity"> {
  if (primary === "antigravity" || primary === "codex") return primary;
  const evidence = await Promise.all(
    [
      "GEMINI.md",
      ".agents/GEMINI.md",
      ".agents/mcp_config.json",
      ".agents/hooks.json",
      ".agents/agents",
      ".gemini/config.json",
    ].map((file) => pathExists(cwd, file)),
  );
  return evidence.some(Boolean) ? "antigravity" : "codex";
}

async function buildUHaulPlan(cwd: string, precedence: readonly ProviderId[]): Promise<UHaulPlan> {
  const collection: CandidateCollection = {
    cwd,
    sharedProvider: await chooseSharedProvider(cwd, precedence[0]),
    candidates: [],
    deletionPaths: new Set<string>(),
    fingerprints: new Map(),
    parseErrors: [],
  };

  await parsePromptSources(collection);
  await parseSkillSources(collection);
  await parseCodexConfig(collection);
  await parseCodexAgentFiles(collection);
  await parseAntigravityConfig(collection);
  await parseCodexHooksJson(collection);
  await parseStandaloneMcpFiles(collection);
  await parseSubagentFiles(collection);
  await parseClaudeSettings(collection);
  await parseCopilotHooks(collection);
  await parseCopilotSettings(collection);
  await parseCommandFiles(collection);

  const detected = countByType(collection.candidates);
  const precedenceResolved = resolveByPrecedence(collection.candidates, precedence);
  const idResolved = assignCanonicalIds(precedenceResolved.selected, precedence);

  const imported = countByType(idResolved.selected);
  const providerSet = new Set<ProviderId>(collection.candidates.map((candidate) => candidate.provider));
  const autoEnabledProviders = precedence.filter((provider) => providerSet.has(provider));

  return {
    selectedCandidates: idResolved.selected,
    detected,
    imported,
    fingerprints: collection.fingerprints,
    deletionPaths: [...collection.deletionPaths].sort((left, right) => left.localeCompare(right)),
    autoEnabledProviders,
    precedenceDrops: precedenceResolved.drops,
    collisionRemaps: idResolved.remaps,
    parseErrors: collection.parseErrors,
  };
}

async function nativeFingerprint(root: string, file: string, bytes: Buffer): Promise<string> {
  const stat = await fs.lstat(path.join(root, file));
  return sha256(bytes) + ":" + (stat.mode & 0o777);
}

function isBlockedWorkspacePath(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (("code" in error && error.code === "ENOTDIR") || error.message.startsWith("Workspace path crosses a symlink:"))
  );
}

async function optionalNativeStat(cwd: string, file: string, linkedPath: "skip" | "reject" = "skip") {
  try {
    return await workspacePathStat(cwd, file);
  } catch (error) {
    // Defer blocked optional paths to preflight if an output actually needs them.
    if (isBlockedWorkspacePath(error) && (linkedPath === "skip" || ("code" in error && error.code === "ENOTDIR")))
      return undefined;
    throw error;
  }
}

async function readNativeFile(collection: CandidateCollection, file: string, optional = false): Promise<Buffer | null> {
  const stat = optional
    ? await optionalNativeStat(collection.cwd, file)
    : await workspacePathStat(collection.cwd, file);
  if (!stat?.isFile()) return null;
  const bytes = await fs.readFile(path.join(collection.cwd, file));
  const hash = await nativeFingerprint(collection.cwd, file, bytes);
  if (collection.fingerprints.has(file) && collection.fingerprints.get(file) !== hash)
    throw new Error("Import source changed while reading: " + file);
  collection.fingerprints.set(file, hash);
  return bytes;
}

async function readNativeText(collection: CandidateCollection, file: string): Promise<string | null> {
  const bytes = await readNativeFile(collection, file, true);
  if (bytes && !isTextFile(bytes)) throw new Error("Expected UTF-8 text in import source: " + file);
  return bytes?.toString("utf8") ?? null;
}

async function importCandidate(cwd: string, candidate: SelectedCandidate): Promise<void> {
  switch (candidate.type) {
    case "prompt-section": {
      const sourceText = /^\uFEFF?---(?!-)/u.test(candidate.sourceText)
        ? "---\n---\n" + candidate.sourceText
        : candidate.sourceText;
      await addPromptSectionEntity(cwd, candidate.assignedId, { sourceText });
      if (candidate.provider === "antigravity" && candidate.sourcePath.endsWith("GEMINI.md")) {
        for (const provider of providerIdSchema.options) {
          const settings = provider === "antigravity" ? { targetPath: candidate.sourcePath } : { enabled: false };
          await fs.writeFile(
            path.join(cwd, defaultPromptSectionOverridePath(candidate.assignedId, provider)),
            JSON.stringify({ version: 1, ...settings }),
          );
        }
      }
      return;
    }
    case "skill": {
      await addSkillEntity(cwd, candidate.assignedId, { files: candidate.files });
      return;
    }
    case "mcp": {
      await addMcpEntity(cwd, candidate.assignedId, { sourceJson: candidate.sourceJson });
      return;
    }
    case "subagent": {
      await addSubagentEntity(cwd, candidate.assignedId, { sourceText: candidate.sourceText });
      for (const provider of providerIdSchema.options) {
        const override = candidate.overridesByProvider[provider];
        if (override && (override.targetPath || Object.keys(override.options ?? {}).length))
          await fs.writeFile(
            path.join(cwd, defaultSubagentOverridePath(candidate.assignedId, provider)),
            JSON.stringify({ version: 1, ...override }),
          );
      }
      return;
    }
    case "hook": {
      await addHookEntity(cwd, candidate.assignedId, { sourceJson: candidate.sourceJson });
      return;
    }
    case "settings": {
      if (candidate.assignedId !== candidate.provider) {
        throw new Error(
          `U_HAUL_SETTINGS_ID_INVALID: expected settings id '${candidate.provider}', received '${candidate.assignedId}'`,
        );
      }
      await addSettingsEntity(cwd, candidate.provider, { sourcePayload: candidate.sourcePayload });
      return;
    }
    case "command": {
      await addCommandEntity(cwd, candidate.assignedId, { sourceText: candidate.sourceText });
      return;
    }
  }
}

function summarizeApplyResult(result: ApplyResult): UHaulApplySummary {
  const errorDiagnostics = result.diagnostics.filter((diagnostic) => diagnostic.severity === "error").length;
  return {
    operations: result.operations.length,
    writtenArtifacts: result.writtenArtifacts.length,
    prunedArtifacts: result.prunedArtifacts.length,
    diagnostics: result.diagnostics.length,
    errorDiagnostics,
  };
}

async function parsePromptSources(collection: CandidateCollection): Promise<void> {
  await parsePromptFile(collection, collection.sharedProvider, "AGENTS.md");
  await parsePromptFile(collection, "antigravity", "GEMINI.md", "gemini-rules");
  await parsePromptFile(collection, "antigravity", ".agents/GEMINI.md", "gemini-agent-rules");
  await parsePromptFile(collection, "claude", "CLAUDE.md");
  await parsePromptFile(collection, "copilot", ".github/copilot-instructions.md");
}

async function parsePromptFile(
  collection: CandidateCollection,
  provider: ProviderId,
  relativePath: string,
  id = "system",
): Promise<void> {
  const text = await readNativeText(collection, relativePath);
  if (text === null) {
    return;
  }

  if (text.trim().length === 0) {
    pushParseError(collection, relativePath, "prompt file is empty");
    return;
  }

  pushCandidate(collection, {
    type: "prompt-section",
    provider,
    id,
    sourcePath: relativePath,
    sourceText: withSingleTrailingNewline(text),
    compareValue: withSingleTrailingNewline(text),
    fixedId: true,
  });
  collection.deletionPaths.add(relativePath);
}

async function parseSkillSources(collection: CandidateCollection): Promise<void> {
  await parseSkillDirectory(collection, "codex", ".codex/skills");
  await parseSkillDirectory(collection, collection.sharedProvider, ".agents/skills");
  await parseSkillDirectory(collection, "claude", ".claude/skills");
  await parseSkillDirectory(collection, "copilot", ".github/skills");
}

async function parseSkillDirectory(
  collection: CandidateCollection,
  provider: ProviderId,
  relativeDir: string,
): Promise<void> {
  const absoluteDir = path.join(collection.cwd, relativeDir);
  if (!(await optionalNativeStat(collection.cwd, relativeDir, "reject"))?.isDirectory()) {
    return;
  }

  let entries: Dirent[];
  try {
    entries = await fs.readdir(absoluteDir, { withFileTypes: true });
  } catch (error) {
    pushParseError(collection, relativeDir, toErrorMessage(error));
    return;
  }

  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory()) {
      continue;
    }

    const skillId = entry.name;
    if (!assertValidEntityId(collection, "skill", skillId, `${relativeDir}/${entry.name}`)) {
      continue;
    }

    const skillRootAbs = path.join(absoluteDir, entry.name);
    const assets = await fs.readdir(skillRootAbs, { recursive: true, withFileTypes: true });
    const unsupported = assets.find((asset) => !asset.isFile() && !asset.isDirectory());
    if (unsupported) {
      pushParseError(
        collection,
        relativeDir + "/" + skillId,
        "skill contains a link or special file: " + unsupported.name,
      );
      continue;
    }
    const filesAbs = assets.filter((asset) => asset.isFile()).map((asset) => path.join(asset.parentPath, asset.name));
    const files: SkillCandidate["files"] = [];

    for (const fileAbs of filesAbs) {
      const relativeInSkill = normalizeRelativePath(path.relative(skillRootAbs, fileAbs).replace(/\\/g, "/"));
      try {
        if (isSkillOverrideFile(relativeInSkill)) throw new Error("Name is reserved for harness provider overrides");
        const buffer = await readNativeFile(collection, relativeDir + "/" + entry.name + "/" + relativeInSkill);
        if (!buffer) throw new Error("File disappeared during import");
        const encoding = isTextFile(buffer) ? "utf8" : "base64";
        files.push({
          path: relativeInSkill,
          content: buffer.toString(encoding),
          mode: (await fs.stat(fileAbs)).mode & 0o777,
          encoding,
        });
      } catch (error) {
        const sourcePath = `${relativeDir}/${entry.name}/${relativeInSkill}`;
        pushParseError(collection, sourcePath, `failed to read skill file: ${toErrorMessage(error)}`);
      }
    }

    files.sort((left, right) => left.path.localeCompare(right.path));

    if (!files.some((file) => file.path === "SKILL.md")) {
      pushParseError(collection, `${relativeDir}/${entry.name}`, "skill directory must contain SKILL.md");
      continue;
    }

    pushCandidate(collection, {
      type: "skill",
      provider,
      id: skillId,
      sourcePath: `${relativeDir}/${entry.name}`,
      files,
      compareValue: files.map((file) => ({
        path: file.path,
        content: file.content,
        encoding: file.encoding,
        executable: (file.mode ?? 0) & 0o111,
      })),
    });
    for (const file of files) collection.deletionPaths.add(relativeDir + "/" + entry.name + "/" + file.path);
  }
}

async function parseCodexConfig(collection: CandidateCollection): Promise<void> {
  const relativePath = ".codex/config.toml";
  const text = await readNativeText(collection, relativePath);
  if (text === null) {
    return;
  }

  let payload: Record<string, unknown>;
  try {
    payload = parseTomlAsRecord(text, TOML);
  } catch (error) {
    pushParseError(collection, relativePath, `invalid TOML: ${toErrorMessage(error)}`);
    return;
  }

  const candidateCountBefore = collection.candidates.length;
  const consumedKeys = new Set<string>();
  let importedHooks = false;

  if (Object.hasOwn(payload, "mcp_servers")) {
    consumedKeys.add("mcp_servers");
    parseMcpServers(collection, "codex", `${relativePath}#mcp_servers`, payload.mcp_servers);
  }

  if (Object.hasOwn(payload, "agents")) {
    if (!isRecord(payload.agents)) {
      pushParseError(collection, relativePath, "invalid agents table");
      return;
    }
    const roles = Object.entries(payload.agents).filter(([, v]) => isRecord(v));
    const defaults = Object.fromEntries(Object.entries(payload.agents).filter(([, v]) => !isRecord(v)));
    for (const [role, config] of roles) {
      if (isRecord(config) && "config_file" in config) {
        if (typeof config.config_file !== "string") {
          pushParseError(collection, relativePath, "invalid config_file");
          continue;
        }
        const file = normalizeRelativePath(".codex/" + normalizeRelativePath(config.config_file));
        const raw = await readNativeText(collection, file);
        if (!raw) {
          pushParseError(collection, file, "missing agent file");
          continue;
        }
        const { config_file: _, ...inline } = config;
        parseCodexAgents(collection, file, { [role]: { ...parseTomlAsRecord(raw, TOML), ...inline } });
        collection.deletionPaths.add(file);
      } else parseCodexAgents(collection, relativePath, { [role]: config });
    }
    if (Object.keys(defaults).length) payload.agents = defaults;
    else consumedKeys.add("agents");
  }

  if (Object.hasOwn(payload, "notify")) {
    consumedKeys.add("notify");
    parseCodexNotify(collection, `${relativePath}#notify`, payload.notify);
  }

  if (Object.hasOwn(payload, "hooks")) {
    consumedKeys.add("hooks");
    importedHooks = parseGroupedProviderHooks(collection, "codex", `${relativePath}#hooks`, payload.hooks);
  }

  let settingsPayload = Object.fromEntries(Object.entries(payload).filter(([key]) => !consumedKeys.has(key))) as Record<
    string,
    unknown
  >;
  if (importedHooks) {
    settingsPayload = removeDeprecatedCodexHookFeatureAlias(settingsPayload);
  }

  if (Object.keys(settingsPayload).length > 0) {
    pushCandidate(collection, {
      type: "settings",
      provider: "codex",
      id: "codex",
      sourcePath: relativePath,
      sourcePayload: settingsPayload,
      compareValue: settingsPayload,
      fixedId: true,
    });
  }

  if (collection.candidates.length > candidateCountBefore) {
    collection.deletionPaths.add(relativePath);
  }
}

async function parseCodexHooksJson(collection: CandidateCollection): Promise<void> {
  const relativePath = ".codex/hooks.json";
  const text = await readNativeText(collection, relativePath);
  if (text === null) {
    return;
  }

  let payload: Record<string, unknown>;
  try {
    payload = parseJsonAsRecord(text);
  } catch (error) {
    pushParseError(collection, relativePath, `invalid JSON: ${toErrorMessage(error)}`);
    return;
  }

  const candidateCountBefore = collection.candidates.length;
  if (Object.keys(payload).some((key) => key !== "hooks" && key !== "$schema")) {
    pushParseError(collection, relativePath, "unsupported fields alongside hooks");
    return;
  }
  parseGroupedProviderHooks(collection, "codex", `${relativePath}#hooks`, payload.hooks);

  if (collection.candidates.length > candidateCountBefore) {
    collection.deletionPaths.add(relativePath);
  }
}

function removeDeprecatedCodexHookFeatureAlias(settingsPayload: Record<string, unknown>): Record<string, unknown> {
  const features = settingsPayload.features;
  if (!isRecord(features) || !Object.hasOwn(features, "codex_hooks")) {
    return settingsPayload;
  }

  const { codex_hooks: hookPolicy, ...remainingFeatures } = features;
  if (remainingFeatures.hooks === undefined && hookPolicy === false) remainingFeatures.hooks = false;
  const output = { ...settingsPayload };
  if (Object.keys(remainingFeatures).length > 0) {
    output.features = remainingFeatures;
  } else {
    delete output.features;
  }
  return output;
}

function parseCodexAgents(collection: CandidateCollection, sourcePath: string, value: unknown): void {
  if (!isRecord(value)) {
    pushParseError(collection, sourcePath, "expected TOML table for 'agents'");
    return;
  }

  for (const [agentId, rawAgent] of sortedEntries(value)) {
    if (!assertValidEntityId(collection, "subagent", agentId, `${sourcePath}.${agentId}`)) {
      continue;
    }

    if (!isRecord(rawAgent)) {
      pushParseError(collection, `${sourcePath}.${agentId}`, "agent definition must be an object");
      continue;
    }

    const description = asNonEmptyString(rawAgent.description);
    const instructions = asNonEmptyString(rawAgent.developer_instructions);
    if (!description) {
      pushParseError(collection, `${sourcePath}.${agentId}`, "agent.description must be a non-empty string");
      continue;
    }
    if (!instructions) {
      pushParseError(collection, `${sourcePath}.${agentId}`, "agent.developer_instructions must be a non-empty string");
      continue;
    }

    const { name = agentId, description: _description, developer_instructions: _instructions, ...options } = rawAgent;
    if (typeof name !== "string") {
      pushParseError(collection, sourcePath, "agent name must be a string");
      continue;
    }
    codexAgentOptions(options);
    const canonical: CanonicalSubagent = { id: agentId, name, description, body: instructions, metadata: options };
    const sourceText = renderSubagentMarkdown(canonical, {});
    const parsed = parseSubagentDocument(collection, sourceText, `${sourcePath}.${agentId}`, agentId);
    if (!parsed) {
      continue;
    }

    pushCandidate(collection, {
      type: "subagent",
      provider: "codex",
      overridesByProvider: { codex: { options } },
      id: agentId,
      sourcePath: `${sourcePath}.${agentId}`,
      sourceText: parsed.sourceText,
      compareValue: canonical,
    });
  }
}

async function parseCodexAgentFiles(collection: CandidateCollection) {
  const root = ".codex/agents";
  if (!(await optionalNativeStat(collection.cwd, root, "reject"))?.isDirectory()) return;
  for (const file of await listFilesRecursively(path.join(collection.cwd, root))) {
    const source = normalizeRelativePath(path.relative(collection.cwd, file));
    if (path.posix.dirname(source) !== root || !source.endsWith(".toml") || collection.deletionPaths.has(source))
      continue;
    const text = await readNativeText(collection, source);
    if (text === null) {
      pushParseError(collection, source, "agent disappeared during import");
      continue;
    }
    const value = parseTomlAsRecord(text, TOML);
    if (!asNonEmptyString(value.name)) {
      pushParseError(collection, source, "standalone agent requires name");
      continue;
    }
    parseCodexAgents(collection, source, { [path.basename(file, ".toml")]: value });
    collection.deletionPaths.add(source);
  }
}

async function parseAntigravityConfig(collection: CandidateCollection) {
  const config = ".gemini/config.json";
  const settings = await readNativeText(collection, config);
  if (settings !== null) {
    const sourcePayload = parseJsonAsRecord(settings);
    pushCandidate(collection, {
      type: "settings",
      provider: "antigravity",
      id: "antigravity",
      fixedId: true,
      sourcePath: config,
      sourcePayload,
      compareValue: sourcePayload,
    });
    collection.deletionPaths.add(config);
  }
  const file = ".agents/hooks.json";
  const raw = await readNativeText(collection, file);
  if (raw === null) return;
  const groups = Object.entries(parseJsonAsRecord(raw));
  if (groups.length === 0) return;
  for (const [id, definition] of groups) {
    if (!isRecord(definition) || !assertValidEntityId(collection, "hook", id, file)) {
      pushParseError(collection, file, "invalid hook group");
      continue;
    }
    const events: Record<string, unknown[]> = {};
    for (const [name, list] of Object.entries(definition)) {
      if (name === "enabled" && list === true) continue;
      const event = nativeToCanonicalHookEvent("antigravity", name);
      if (!event || !Array.isArray(list)) {
        pushParseError(collection, file, "unsupported hook field " + name);
        continue;
      }
      const grouped = getHookEventCapability("antigravity", event)?.matcher;
      const handlers: unknown[] = [];
      for (const row of list) {
        const group = grouped ? row : { hooks: [row] };
        if (
          !isRecord(group) ||
          !Array.isArray(group.hooks) ||
          ("matcher" in group && typeof group.matcher !== "string") ||
          Object.keys(group).some((k) => !["matcher", "hooks"].includes(k))
        ) {
          pushParseError(collection, file, "invalid hook group");
          continue;
        }
        for (const entry of group.hooks) {
          if (!isRecord(entry)) {
            pushParseError(collection, file, "invalid handler");
            continue;
          }
          const handler = parseCommandHookHandler(collection, entry, { sourcePath: file, allowMatcher: false });
          if (handler) handlers.push({ ...handler, ...(group.matcher ? { matcher: group.matcher } : {}) });
        }
      }
      events[event] = handlers;
    }
    const sourceJson = { mode: "strict", events };
    pushCandidate(collection, {
      type: "hook",
      provider: "antigravity",
      id,
      sourcePath: file,
      sourceJson,
      compareValue: sourceJson,
    });
  }
  collection.deletionPaths.add(file);
}

function parseCodexNotify(collection: CandidateCollection, sourcePath: string, value: unknown): void {
  const notifyCommand = parseNotifyCommand(value);
  if (!notifyCommand) {
    pushParseError(collection, sourcePath, "notify must be a non-empty string or non-empty string array");
    return;
  }

  addHookCandidate(collection, {
    provider: "codex",
    id: "turn_complete",
    event: "turn_complete",
    handlers: [
      {
        type: "notify",
        event: "agent-turn-complete",
        command: notifyCommand,
      },
    ],
    sourcePath,
  });
}

function parseMcpServers(
  collection: CandidateCollection,
  provider: ProviderId,
  sourcePath: string,
  value: unknown,
): void {
  if (!isRecord(value)) {
    pushParseError(collection, sourcePath, "expected MCP servers object");
    return;
  }

  for (const [serverId, serverConfig] of sortedEntries(value)) {
    const candidateId = normalizeMcpServerId(serverId);
    if (!assertValidEntityId(collection, "mcp", candidateId, `${sourcePath}.${serverId}`)) {
      continue;
    }

    const sourceJson = {
      servers: {
        [serverId]: serverConfig,
      },
    };

    pushCandidate(collection, {
      type: "mcp",
      provider,
      id: candidateId,
      sourcePath: `${sourcePath}.${serverId}`,
      sourceJson,
      compareValue: sourceJson,
    });
  }
}

async function parseStandaloneMcpFiles(collection: CandidateCollection): Promise<void> {
  await parseMcpFile(collection, "antigravity", ".agents/mcp_config.json", ["mcpServers"]);
  await parseMcpFile(collection, "claude", ".mcp.json", ["mcpServers", "servers"]);
  await parseMcpFile(collection, "copilot", ".vscode/mcp.json", ["servers"]);
}

async function parseMcpFile(
  collection: CandidateCollection,
  provider: ProviderId,
  relativePath: string,
  candidateKeys: string[],
): Promise<void> {
  const text = await readNativeText(collection, relativePath);
  if (text === null) {
    return;
  }

  let payload: Record<string, unknown>;
  try {
    payload = parseJsonAsRecord(text);
  } catch (error) {
    pushParseError(collection, relativePath, `invalid JSON: ${toErrorMessage(error)}`);
    return;
  }

  let servers: Record<string, unknown> | undefined;
  for (const key of candidateKeys) {
    if (Object.hasOwn(payload, key)) {
      const candidate = payload[key];
      if (!isRecord(candidate)) {
        pushParseError(collection, relativePath, `'${key}' must be an object`);
        return;
      }
      servers = candidate;
      break;
    }
  }

  if (!servers || Object.keys(payload).length !== 1) {
    pushParseError(collection, relativePath, "unsupported MCP document fields");
    return;
  }

  const candidateCountBefore = collection.candidates.length;
  parseMcpServers(collection, provider, `${relativePath}#${candidateKeys.join("|")}`, servers);
  if (collection.candidates.length > candidateCountBefore) {
    collection.deletionPaths.add(relativePath);
  }
}

async function parseSubagentFiles(collection: CandidateCollection): Promise<void> {
  await parseSubagentDirectory(collection, "antigravity", ".agents/agents", ".md");
  await parseSubagentDirectory(collection, "claude", ".claude/agents", ".md");
  await parseSubagentDirectory(collection, "copilot", ".github/agents", ".agent.md");
}

async function parseSubagentDirectory(
  collection: CandidateCollection,
  provider: ProviderId,
  relativeDir: string,
  suffix: string,
): Promise<void> {
  const absoluteDir = path.join(collection.cwd, relativeDir);
  if (!(await optionalNativeStat(collection.cwd, relativeDir, "reject"))?.isDirectory()) {
    return;
  }

  let entries: Dirent[];
  try {
    entries = await fs.readdir(absoluteDir, { withFileTypes: true });
  } catch (error) {
    pushParseError(collection, relativeDir, toErrorMessage(error));
    return;
  }

  const antigravityNames = new Map<string, string>();
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const nested = provider === "antigravity" && entry.isDirectory();
    if (!nested && !(entry.isFile() && entry.name.endsWith(suffix))) continue;
    const subagentId = nested ? entry.name : entry.name.slice(0, -suffix.length);
    const sourcePath = `${relativeDir}/${entry.name}${nested ? "/agent.md" : ""}`;
    let text: string;
    try {
      const value = await readNativeText(collection, sourcePath);
      if (value === null && nested) continue;
      if (value === null) throw new Error("File disappeared during import");
      text = value;
    } catch (error) {
      pushParseError(collection, sourcePath, `failed to read subagent file: ${toErrorMessage(error)}`);
      continue;
    }

    if (!assertValidEntityId(collection, "subagent", subagentId, sourcePath)) continue;
    const parsed = parseSubagentDocument(collection, text, sourcePath, subagentId);
    if (!parsed) {
      continue;
    }

    if (provider === "antigravity") {
      const prior = antigravityNames.get(parsed.canonical.name);
      if (prior) {
        pushParseError(collection, sourcePath, `agent name '${parsed.canonical.name}' also appears in '${prior}'`);
        continue;
      }
      antigravityNames.set(parsed.canonical.name, sourcePath);
    }
    pushCandidate(collection, {
      type: "subagent",
      provider,
      id: subagentId,
      sourcePath,
      overridesByProvider: {
        [provider]: {
          options:
            provider === "antigravity" ? { mainAgent: true, ...parsed.canonical.metadata } : parsed.canonical.metadata,
          ...(nested ? { targetPath: sourcePath } : {}),
        },
      },
      sourceText: renderSubagentMarkdown(parsed.canonical, {}),
      compareValue: parsed.canonical,
    });
    collection.deletionPaths.add(sourcePath);
  }
}

async function parseClaudeSettings(collection: CandidateCollection): Promise<void> {
  const relativePath = ".claude/settings.json";
  const text = await readNativeText(collection, relativePath);
  if (text === null) {
    return;
  }

  let payload: Record<string, unknown>;
  try {
    payload = parseJsonAsRecord(text);
  } catch (error) {
    pushParseError(collection, relativePath, `invalid JSON: ${toErrorMessage(error)}`);
    return;
  }

  const candidateCountBefore = collection.candidates.length;

  if (Object.hasOwn(payload, "hooks")) {
    parseGroupedProviderHooks(collection, "claude", `${relativePath}#hooks`, payload.hooks);
  }

  const settingsPayload = Object.fromEntries(Object.entries(payload).filter(([key]) => key !== "hooks")) as Record<
    string,
    unknown
  >;

  if (Object.keys(settingsPayload).length > 0) {
    pushCandidate(collection, {
      type: "settings",
      provider: "claude",
      id: "claude",
      sourcePath: relativePath,
      sourcePayload: settingsPayload,
      compareValue: settingsPayload,
      fixedId: true,
    });
  }

  if (collection.candidates.length > candidateCountBefore) {
    collection.deletionPaths.add(relativePath);
  }
}

function parseGroupedProviderHooks(
  collection: CandidateCollection,
  provider: "claude" | "codex",
  sourcePath: string,
  hooksValue: unknown,
): boolean {
  if (!isRecord(hooksValue)) {
    pushParseError(collection, sourcePath, "hooks must be an object");
    return false;
  }

  let importedAny = false;
  const providerLabel = provider === "codex" ? "Codex" : "Claude";

  for (const [providerEvent, groupsValue] of sortedEntries(hooksValue)) {
    const canonicalEvent = nativeToCanonicalHookEvent(provider, providerEvent);
    if (!canonicalEvent) {
      pushParseError(collection, `${sourcePath}.${providerEvent}`, `unsupported ${providerLabel} hook event`);
      continue;
    }
    const eventCapability = getHookEventCapability(provider, canonicalEvent);

    if (!Array.isArray(groupsValue)) {
      pushParseError(collection, `${sourcePath}.${providerEvent}`, "event groups must be an array");
      continue;
    }

    const handlers: Array<Record<string, unknown>> = [];

    for (let index = 0; index < groupsValue.length; index += 1) {
      const group = groupsValue[index];
      if (!isRecord(group)) {
        pushParseError(collection, `${sourcePath}.${providerEvent}[${index}]`, "group entry must be an object");
        continue;
      }

      if (
        Object.keys(group).some((k) => !["hooks", "matcher"].includes(k)) ||
        (Object.hasOwn(group, "matcher") && typeof group.matcher !== "string") ||
        (group.matcher && !eventCapability?.matcher)
      ) {
        pushParseError(collection, sourcePath, "unsupported hook group or matcher on " + providerEvent);
        continue;
      }
      const matcher = asNonEmptyString(group.matcher);
      const hookEntries = group.hooks;
      if (!Array.isArray(hookEntries)) {
        pushParseError(collection, `${sourcePath}.${providerEvent}[${index}]`, "group.hooks must be an array");
        continue;
      }

      for (let hookIndex = 0; hookIndex < hookEntries.length; hookIndex += 1) {
        const hook = hookEntries[hookIndex];
        if (!isRecord(hook)) {
          pushParseError(
            collection,
            `${sourcePath}.${providerEvent}[${index}].hooks[${hookIndex}]`,
            "hook entry must be an object",
          );
          continue;
        }

        let commandHook = hook;
        if (provider === "codex" && ("commandWindows" in hook || "command_windows" in hook)) {
          const { commandWindows, command_windows, ...rest } = hook;
          if (("commandWindows" in hook && "command_windows" in hook) || "windows" in rest) {
            pushParseError(collection, sourcePath, "duplicate Windows command override");
            continue;
          }
          commandHook = { ...rest, windows: commandWindows ?? command_windows };
        }
        const parsed = parseCommandHookHandler(collection, commandHook, {
          sourcePath: `${sourcePath}.${providerEvent}[${index}].hooks[${hookIndex}]`,
          allowMatcher: false,
          allowStatusMessage: true,
        });
        if (!parsed) {
          continue;
        }

        if (matcher && eventCapability?.matcher) {
          parsed.matcher = matcher;
        }

        handlers.push(parsed);
      }
    }

    if (handlers.length > 0) {
      importedAny = true;
      addHookCandidate(collection, {
        provider,
        id: canonicalEvent,
        event: canonicalEvent,
        handlers,
        sourcePath: `${sourcePath}.${providerEvent}`,
      });
    }
  }

  return importedAny;
}

async function parseCopilotHooks(collection: CandidateCollection): Promise<void> {
  const relativePath = ".github/hooks/harness.generated.json";
  const text = await readNativeText(collection, relativePath);
  if (text === null) {
    return;
  }

  let payload: Record<string, unknown>;
  try {
    payload = parseJsonAsRecord(text);
  } catch (error) {
    pushParseError(collection, relativePath, `invalid JSON: ${toErrorMessage(error)}`);
    return;
  }

  if (
    Object.keys(payload).some((key) => !["version", "hooks", "$schema"].includes(key)) ||
    (payload.version !== undefined && payload.version !== 1)
  ) {
    pushParseError(collection, relativePath, "unsupported hook document fields or version");
    return;
  }
  const hooks = payload.hooks;
  if (!isRecord(hooks)) {
    pushParseError(collection, `${relativePath}#hooks`, "hooks must be an object");
    return;
  }

  const candidateCountBefore = collection.candidates.length;

  for (const [providerEvent, entriesValue] of sortedEntries(hooks)) {
    const canonicalEvent = nativeToCanonicalHookEvent("copilot", providerEvent);
    if (!canonicalEvent) {
      pushParseError(collection, `${relativePath}#hooks.${providerEvent}`, "unsupported Copilot hook event");
      continue;
    }

    if (!Array.isArray(entriesValue)) {
      pushParseError(collection, `${relativePath}#hooks.${providerEvent}`, "event handlers must be an array");
      continue;
    }

    const handlers: Array<Record<string, unknown>> = [];

    for (let index = 0; index < entriesValue.length; index += 1) {
      const hook = entriesValue[index];
      if (!isRecord(hook)) {
        pushParseError(collection, `${relativePath}#hooks.${providerEvent}[${index}]`, "hook entry must be an object");
        continue;
      }

      const parsed = parseCommandHookHandler(collection, hook, {
        sourcePath: `${relativePath}#hooks.${providerEvent}[${index}]`,
        allowMatcher: true,
      });
      if (!parsed) {
        continue;
      }

      handlers.push(parsed);
    }

    if (handlers.length > 0) {
      addHookCandidate(collection, {
        provider: "copilot",
        id: canonicalEvent,
        event: canonicalEvent,
        handlers,
        sourcePath: `${relativePath}#hooks.${providerEvent}`,
      });
    }
  }

  if (collection.candidates.length > candidateCountBefore) {
    collection.deletionPaths.add(relativePath);
  }
}

function parseCommandHookHandler(
  collection: CandidateCollection,
  value: Record<string, unknown>,
  input: { sourcePath: string; allowMatcher: boolean; allowStatusMessage?: boolean },
): Record<string, unknown> | undefined {
  const allowed = [
    "command",
    "type",
    "cwd",
    "env",
    "timeout",
    "timeoutSec",
    "windows",
    "linux",
    "osx",
    "bash",
    "powershell",
    ...(input.allowMatcher ? ["matcher"] : []),
    ...(input.allowStatusMessage ? ["statusMessage"] : []),
  ];
  const unknown = Object.keys(value).filter((k) => !allowed.includes(k));
  if (unknown.length) {
    pushParseError(collection, input.sourcePath, "unsupported hook fields: " + unknown.join(", "));
    return undefined;
  }
  const type = value.type;
  if (typeof type !== "undefined" && type !== "command") {
    pushParseError(collection, input.sourcePath, "hook handler type must be 'command'");
    return undefined;
  }

  const matcher = asNonEmptyString(value.matcher);
  if (matcher && !input.allowMatcher) {
    pushParseError(collection, input.sourcePath, "matcher is not supported for this hook format");
    return undefined;
  }

  const command = asNonEmptyString(value.command);
  const windows = asNonEmptyString(value.windows);
  const linux = asNonEmptyString(value.linux);
  const osx = asNonEmptyString(value.osx);
  const bash = asNonEmptyString(value.bash);
  const powershell = asNonEmptyString(value.powershell);

  if (!command && !windows && !linux && !osx && !bash && !powershell) {
    pushParseError(
      collection,
      input.sourcePath,
      "hook handler must define one of command/windows/linux/osx/bash/powershell",
    );
    return undefined;
  }

  const output: Record<string, unknown> = {
    type: "command",
  };

  if (matcher) output.matcher = matcher;
  if (command) output.command = command;
  if (windows) output.windows = windows;
  if (linux) output.linux = linux;
  if (osx) output.osx = osx;
  if (bash) output.bash = bash;
  if (powershell) output.powershell = powershell;

  const statusMessage = asNonEmptyString(value.statusMessage);
  if (Object.hasOwn(value, "statusMessage") && input.allowStatusMessage) {
    if (!statusMessage) {
      pushParseError(collection, input.sourcePath, "statusMessage must be a non-empty string");
      return undefined;
    }
    output.statusMessage = statusMessage;
  }

  const cwd = asNonEmptyString(value.cwd);
  if (cwd) {
    output.cwd = cwd;
  }

  if (Object.hasOwn(value, "env")) {
    const env = asStringRecord(value.env);
    if (!env) {
      pushParseError(collection, input.sourcePath, "env must be an object with string values");
      return undefined;
    }
    output.env = env;
  }

  const timeout = asPositiveNumber(value.timeout);
  const timeoutSec = asPositiveNumber(value.timeoutSec);
  if (Object.hasOwn(value, "timeout") && !timeout) {
    pushParseError(collection, input.sourcePath, "timeout must be a positive number");
    return undefined;
  }
  if (Object.hasOwn(value, "timeoutSec") && !timeoutSec) {
    pushParseError(collection, input.sourcePath, "timeoutSec must be a positive number");
    return undefined;
  }

  if (timeout) {
    output.timeout = timeout;
  } else if (timeoutSec) {
    output.timeoutSec = timeoutSec;
  }

  return output;
}

function addHookCandidate(
  collection: CandidateCollection,
  input: {
    provider: ProviderId;
    id: string;
    event: CanonicalHookEvent;
    handlers: Array<Record<string, unknown>>;
    sourcePath: string;
  },
): void {
  if (!assertValidEntityId(collection, "hook", input.id, input.sourcePath)) {
    return;
  }

  const sourceJson = {
    mode: "strict",
    events: {
      [input.event]: input.handlers,
    },
  };

  const parsed = parseCanonicalHookDocument(sourceJson, input.sourcePath, input.id);
  const errors = parsed.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (errors.length > 0 || !parsed.canonical) {
    const message = errors.map((diagnostic) => diagnostic.message).join("; ");
    pushParseError(collection, input.sourcePath, message || "invalid canonical hook definition");
    return;
  }

  pushCandidate(collection, {
    type: "hook",
    provider: input.provider,
    id: input.id,
    sourcePath: input.sourcePath,
    sourceJson,
    compareValue: parsed.canonical,
  });
}

async function parseCopilotSettings(collection: CandidateCollection): Promise<void> {
  const relativePath = ".vscode/settings.json";
  const text = await readNativeText(collection, relativePath);
  if (text === null) {
    return;
  }

  let payload: Record<string, unknown>;
  try {
    payload = parseJsonAsRecord(text);
  } catch (error) {
    pushParseError(collection, relativePath, `invalid JSON: ${toErrorMessage(error)}`);
    return;
  }

  if (Object.keys(payload).length === 0) {
    return;
  }

  pushCandidate(collection, {
    type: "settings",
    provider: "copilot",
    id: "copilot",
    sourcePath: relativePath,
    sourcePayload: payload,
    compareValue: payload,
    fixedId: true,
  });
  collection.deletionPaths.add(relativePath);
}

async function parseCommandFiles(collection: CandidateCollection): Promise<void> {
  await parseCommandDirectory(collection, "claude", ".claude/commands", ".md");
  await parseCommandDirectory(collection, "copilot", ".github/prompts", ".prompt.md");
}

async function parseCommandDirectory(
  collection: CandidateCollection,
  provider: ProviderId,
  relativeDir: string,
  suffix: string,
): Promise<void> {
  const absoluteDir = path.join(collection.cwd, relativeDir);
  if (!(await optionalNativeStat(collection.cwd, relativeDir, "reject"))?.isDirectory()) {
    return;
  }

  let entries: Dirent[];
  try {
    entries = await fs.readdir(absoluteDir, { withFileTypes: true });
  } catch (error) {
    pushParseError(collection, relativeDir, toErrorMessage(error));
    return;
  }

  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isFile() || !entry.name.endsWith(suffix)) {
      continue;
    }

    const commandId = entry.name.slice(0, -suffix.length);
    const sourcePath = `${relativeDir}/${entry.name}`;
    if (!assertValidEntityId(collection, "command", commandId, sourcePath)) {
      continue;
    }

    let text: string;
    try {
      const value = await readNativeText(collection, sourcePath);
      if (value === null) throw new Error("File disappeared during import");
      text = value;
    } catch (error) {
      pushParseError(collection, sourcePath, `failed to read command file: ${toErrorMessage(error)}`);
      continue;
    }

    const parsed = parseCanonicalCommandDocument(text, sourcePath, commandId);
    const errors = parsed.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
    if (errors.length > 0 || !parsed.canonical) {
      const message = errors.map((diagnostic) => diagnostic.message).join("; ");
      pushParseError(collection, sourcePath, message || "invalid command definition");
      continue;
    }

    pushCandidate(collection, {
      type: "command",
      provider,
      id: commandId,
      sourcePath,
      sourceText: withSingleTrailingNewline(text),
      compareValue: parsed.canonical,
    });
    collection.deletionPaths.add(sourcePath);
  }
}

function parseSubagentDocument(
  collection: CandidateCollection,
  text: string,
  sourcePath: string,
  entityId: string,
): ParsedSubagentDocument | undefined {
  let parsedMatter: ReturnType<typeof parseFrontmatter>;
  try {
    parsedMatter = parseFrontmatter(text);
  } catch (error) {
    pushParseError(collection, sourcePath, `invalid frontmatter: ${toErrorMessage(error)}`);
    return undefined;
  }

  if (!isRecord(parsedMatter.data)) {
    pushParseError(collection, sourcePath, "subagent frontmatter must be an object");
    return undefined;
  }

  const name = asNonEmptyString(parsedMatter.data.name);
  const description = asNonEmptyString(parsedMatter.data.description);
  const body = parsedMatter.content.trim();

  if (!name) {
    pushParseError(collection, sourcePath, "subagent frontmatter requires non-empty 'name'");
    return undefined;
  }

  if (!description) {
    pushParseError(collection, sourcePath, "subagent frontmatter requires non-empty 'description'");
    return undefined;
  }

  if (body.length === 0) {
    pushParseError(collection, sourcePath, "subagent body cannot be empty");
    return undefined;
  }

  const metadata = Object.fromEntries(
    Object.entries(parsedMatter.data).filter(([key]) => key !== "name" && key !== "description"),
  ) as Record<string, unknown>;

  return {
    canonical: {
      id: entityId,
      name,
      description,
      body,
      metadata,
    },
    sourceText: withSingleTrailingNewline(text),
  };
}

function resolveByPrecedence(
  candidates: UHaulCandidate[],
  precedence: readonly ProviderId[],
): { selected: UHaulCandidate[]; drops: UHaulPrecedenceDrop[] } {
  const groups = new Map<string, UHaulCandidate[]>();

  for (const candidate of candidates) {
    const key = `${candidate.type}:${candidate.id}`;
    const existing = groups.get(key);
    if (existing) {
      existing.push(candidate);
    } else {
      groups.set(key, [candidate]);
    }
  }

  const selected: UHaulCandidate[] = [];
  const drops: UHaulPrecedenceDrop[] = [];

  for (const key of [...groups.keys()].sort((left, right) => left.localeCompare(right))) {
    const group = groups.get(key);
    if (!group || group.length === 0) {
      continue;
    }

    const ordered = [...group].sort((left, right) => compareCandidatePriority(left, right, precedence));
    const winner = ordered[0];
    if (!winner) {
      continue;
    }

    const perProvider = new Map<ProviderId, UHaulCandidate>();
    for (const candidate of ordered) {
      const existing = perProvider.get(candidate.provider);
      if (existing && !deepEqual(existing.compareValue, candidate.compareValue)) {
        throw new Error("U_HAUL_PARSE_FAILED: Conflicting native definitions for " + key + " in " + candidate.provider);
      }
      perProvider.set(candidate.provider, candidate);
    }
    if (winner.type === "subagent") {
      const overridesByProvider = { ...winner.overridesByProvider };
      for (const candidate of perProvider.values()) {
        if (candidate.type === "subagent") Object.assign(overridesByProvider, candidate.overridesByProvider);
      }
      selected.push({ ...winner, overridesByProvider });
    } else {
      selected.push(winner);
    }

    for (let index = 1; index < ordered.length; index += 1) {
      const dropped = ordered[index];
      if (!dropped) {
        continue;
      }

      drops.push({
        entityType: dropped.type,
        id: dropped.id,
        keptProvider: winner.provider,
        droppedProvider: dropped.provider,
        keptSourcePath: winner.sourcePath,
        droppedSourcePath: dropped.sourcePath,
        reason: deepEqual(winner.compareValue, dropped.compareValue) ? "duplicate" : "conflict",
      });
    }
  }

  return {
    selected: selected.sort((left, right) => compareCandidatePriority(left, right, precedence)),
    drops: drops.sort((left, right) => {
      const typeCompare = left.entityType.localeCompare(right.entityType);
      if (typeCompare !== 0) {
        return typeCompare;
      }

      const idCompare = left.id.localeCompare(right.id);
      if (idCompare !== 0) {
        return idCompare;
      }

      const providerCompare = left.droppedProvider.localeCompare(right.droppedProvider);
      if (providerCompare !== 0) {
        return providerCompare;
      }

      return left.droppedSourcePath.localeCompare(right.droppedSourcePath);
    }),
  };
}

function assignCanonicalIds(
  candidates: UHaulCandidate[],
  precedence: readonly ProviderId[],
): { selected: SelectedCandidate[]; remaps: UHaulCollisionRemap[] } {
  const sorted = [...candidates].sort((left, right) => compareAssignmentPriority(left, right, precedence));
  const usedIds = new Set<string>();
  const remaps: UHaulCollisionRemap[] = [];
  const selected: SelectedCandidate[] = [];

  for (const candidate of sorted) {
    if (candidate.fixedId) {
      if (usedIds.has(candidate.id)) {
        throw new Error(`U_HAUL_FIXED_ID_COLLISION: fixed id '${candidate.id}' is already in use`);
      }

      usedIds.add(candidate.id);
      selected.push({
        ...candidate,
        assignedId: candidate.id,
      });
      continue;
    }

    let assignedId = candidate.id;
    if (usedIds.has(assignedId)) {
      const base = `${candidate.id}-${candidate.type}`;
      assignedId = base;
      let suffix = 2;
      while (usedIds.has(assignedId)) {
        assignedId = `${base}-${suffix}`;
        suffix += 1;
      }

      remaps.push({
        entityType: candidate.type,
        provider: candidate.provider,
        fromId: candidate.id,
        toId: assignedId,
      });
    }

    usedIds.add(assignedId);
    selected.push({
      ...candidate,
      assignedId,
    });
  }

  return {
    selected,
    remaps,
  };
}

function compareCandidatePriority(
  left: UHaulCandidate,
  right: UHaulCandidate,
  precedence: readonly ProviderId[],
): number {
  const typeCompare = typeOrder(left.type) - typeOrder(right.type);
  if (typeCompare !== 0) {
    return typeCompare;
  }

  const idCompare = left.id.localeCompare(right.id);
  if (idCompare !== 0) {
    return idCompare;
  }

  const providerCompare = providerOrder(left.provider, precedence) - providerOrder(right.provider, precedence);
  if (providerCompare !== 0) {
    return providerCompare;
  }

  return left.sourcePath.localeCompare(right.sourcePath);
}

function compareAssignmentPriority(
  left: UHaulCandidate,
  right: UHaulCandidate,
  precedence: readonly ProviderId[],
): number {
  const leftPriority = fixedIdPriority(left);
  const rightPriority = fixedIdPriority(right);
  if (leftPriority !== rightPriority) {
    return leftPriority - rightPriority;
  }

  return compareCandidatePriority(left, right, precedence);
}

function fixedIdPriority(candidate: UHaulCandidate): number {
  if (candidate.type === "prompt-section") {
    return 0;
  }

  if (candidate.type === "settings") {
    return 1;
  }

  return 2;
}

function providerOrder(provider: ProviderId, precedence: readonly ProviderId[]): number {
  const index = precedence.indexOf(provider);
  return index === -1 ? Number.MAX_SAFE_INTEGER : index;
}

function typeOrder(type: CliEntityType): number {
  const index = U_HAUL_TYPE_ORDER.indexOf(type);
  return index === -1 ? Number.MAX_SAFE_INTEGER : index;
}

async function assertGitSafetyGate(cwd: string, execFileRunner: ExecFileRunner): Promise<void> {
  // Sanitize env to prevent GIT_DIR / GIT_WORK_TREE from spoofing the worktree check
  const sanitizedEnv = { ...process.env };
  delete sanitizedEnv.GIT_DIR;
  delete sanitizedEnv.GIT_WORK_TREE;
  delete sanitizedEnv.GIT_WORKTREE;

  try {
    await execFileRunner("git", ["--version"], { env: sanitizedEnv });
  } catch (error) {
    throw new Error(`U_HAUL_GIT_REQUIRED: git executable not found (${toErrorMessage(error)})`);
  }

  let insideWorktree = "";
  try {
    const result = await execFileRunner("git", ["rev-parse", "--is-inside-work-tree"], { cwd, env: sanitizedEnv });
    insideWorktree = result.stdout.trim().toLowerCase();
  } catch (error) {
    throw new Error(`U_HAUL_GIT_WORKTREE_REQUIRED: unable to verify git worktree (${toErrorMessage(error)})`);
  }

  if (insideWorktree !== "true") {
    throw new Error("U_HAUL_GIT_WORKTREE_REQUIRED: current directory is not inside a git worktree");
  }
}

function pushCandidate(collection: CandidateCollection, candidate: UHaulCandidate): void {
  collection.candidates.push(candidate);
}

function pushParseError(collection: CandidateCollection, sourcePath: string, message: string): void {
  collection.parseErrors.push(`${sourcePath}: ${message}`);
}

function assertValidEntityId(
  collection: CandidateCollection,
  type: Exclude<CliEntityType, "prompt-section" | "settings">,
  id: string,
  sourcePath: string,
): boolean {
  try {
    const manifestType = (type === "mcp" ? "mcp_config" : type) as
      | "skill"
      | "mcp_config"
      | "subagent"
      | "hook"
      | "command";
    validateEntityId(id, manifestType);
    return true;
  } catch (error) {
    pushParseError(collection, sourcePath, toErrorMessage(error));
    return false;
  }
}

function normalizeMcpServerId(serverId: string): string {
  if (/^[a-zA-Z0-9._-]+$/u.test(serverId) && serverId !== "." && serverId !== "..") {
    return serverId;
  }

  const base = serverId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^-+/u, "")
    .replace(/-+$/u, "");
  const fallback = base.length > 0 ? base : "mcp";
  const digest = sha256(serverId).slice(0, 8);
  return `${fallback}-${digest}`;
}

function parseNotifyCommand(value: unknown): string | string[] | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }

  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }

  const command: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      return undefined;
    }
    command.push(entry);
  }

  return command;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const output: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(value)) {
    if (typeof rawValue !== "string") {
      return undefined;
    }
    output[key] = rawValue;
  }

  return output;
}

function asPositiveNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return value;
}

function sortedEntries<T>(value: Record<string, T>): Array<[string, T]> {
  return Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
}

function countByType(candidates: ReadonlyArray<{ type: CliEntityType }>): UHaulEntityCounts {
  const counts = emptyCounts();

  for (const candidate of candidates) {
    counts[candidate.type] += 1;
  }

  return counts;
}

function emptyCounts(): UHaulEntityCounts {
  return {
    "prompt-section": 0,
    skill: 0,
    mcp: 0,
    subagent: 0,
    hook: 0,
    settings: 0,
    command: 0,
  };
}

function sumCounts(counts: UHaulEntityCounts): number {
  return Object.values(counts).reduce((total, value) => total + value, 0);
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function pathExists(cwd: string, relativePath: string): Promise<boolean> {
  const stat = await optionalNativeStat(cwd, relativePath);
  return relativePath === ".agents/agents" ? stat?.isDirectory() === true : stat?.isFile() === true;
}

async function directoryHasMatchingFiles(
  cwd: string,
  relativePath: string,
  predicate: (baseDir: string, relativeFilePath: string) => boolean,
): Promise<boolean> {
  const absolutePath = path.join(cwd, relativePath);
  if (!(await optionalNativeStat(cwd, relativePath))?.isDirectory()) {
    return false;
  }

  const files = await listFilesRecursively(absolutePath);
  for (const file of files) {
    const relativeFilePath = normalizeRelativePath(path.relative(absolutePath, file).replace(/\\/g, "/"));
    if (predicate(absolutePath, relativeFilePath)) {
      return true;
    }
  }

  return false;
}

export function parseUHaulPrecedencePrimary(input?: string): ProviderId | undefined {
  if (!input) {
    return undefined;
  }

  const provider = U_HAUL_DEFAULT_PRECEDENCE.find((id) => id === input);
  if (!provider) {
    throw new Error(
      `INIT_U_HAUL_INVALID_PRECEDENCE: '${input}' is not a valid provider (${U_HAUL_DEFAULT_PRECEDENCE.join(", ")})`,
    );
  }

  return provider;
}
