import fs from "node:fs/promises";
import path from "node:path";
import * as TOML from "@iarna/toml";
import type { ProviderId } from "@madebywild/agent-harness-manifest";
import { DEFAULT_REGISTRY_ID, providerIdSchema } from "@madebywild/agent-harness-manifest";
import { fetchEntityFromRegistry } from "../entity-registries.js";
import {
  defaultCommandSourcePath,
  defaultHookSourcePath,
  defaultMcpSourcePath,
  defaultPromptSectionSourcePath,
  defaultSettingsSourcePath,
  defaultSkillImportMetadataPath,
  defaultSkillOverridePath,
  defaultSkillSourcePath,
  defaultSubagentSourcePath,
  entityOverridePath,
  resolveHarnessPaths,
} from "../paths.js";
import { listFilesRecursively, removeIfExists, writeLock, writeManifest } from "../repository.js";
import type {
  AgentsManifest,
  CliEntityType,
  EntityType,
  RegistryPullResult,
  RegistryRevision,
  RemoveResult,
} from "../types.js";
import { CLI_ENTITY_TO_MANIFEST_ENTITY, CLI_ENTITY_TYPES } from "../types.js";
import {
  ensureParentDir,
  exists,
  normalizeRelativePath,
  nowIso,
  parseJsonAsRecord,
  parseTomlAsRecord,
  sha256,
  stableStringify,
  withSingleTrailingNewline,
  workspacePathStat,
  writeFileAtomic,
} from "../utils.js";
import {
  readLockOrDefault,
  readManifestOrThrow,
  removeLockEntityRecord,
  setLockEntityRecord,
  upsertLockEntityRecord,
  writeManagedSourceIndex,
} from "./state.js";
import {
  computeSkillSourceSha,
  isSkillOverrideFile,
  manifestEntityTypeToCliEntityType,
  registryIdFromInput,
  resolveEntityRegistrySelection,
  sortEntities,
  validateEntityId,
} from "./utils.js";

export async function ensureOverrideFiles(
  cwd: string,
  entityType: Exclude<EntityType, "settings">,
  entityId: string,
  existing?: Partial<Record<ProviderId, string>>,
): Promise<{
  overrides: Partial<Record<ProviderId, string>>;
  overrideShaByProvider: Partial<Record<ProviderId, string>>;
}> {
  const overrides: Partial<Record<ProviderId, string>> = {};
  const overrideShaByProvider: Partial<Record<ProviderId, string>> = {};
  const entity = { type: entityType, id: entityId, overrides: existing };

  for (const provider of providerIdSchema.options) {
    const overridePath = entityOverridePath(entity, provider);
    overrides[provider] = overridePath;

    const absolute = path.join(cwd, overridePath);
    if (!(await exists(absolute))) {
      await ensureParentDir(absolute);
      await fs.writeFile(absolute, "version: 1\n", "utf8");
    }

    const text = await fs.readFile(absolute, "utf8");
    overrideShaByProvider[provider] = sha256(text);
  }

  return { overrides, overrideShaByProvider };
}

export async function readCurrentSourceSha(cwd: string, entity: AgentsManifest["entities"][number]): Promise<string> {
  const sourceAbs = path.join(cwd, entity.sourcePath);
  if (entity.type === "prompt_section") {
    const text = await fs.readFile(sourceAbs, "utf8");
    return sha256(text);
  }

  if (entity.type === "subagent") {
    const text = await fs.readFile(sourceAbs, "utf8");
    return sha256(text);
  }

  if (entity.type === "mcp_config") {
    const text = await fs.readFile(sourceAbs, "utf8");
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`MCP source '${entity.sourcePath}' must be a JSON object`);
    }
    return sha256(stableStringify(parsed));
  }

  if (entity.type === "hook") {
    const text = await fs.readFile(sourceAbs, "utf8");
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Hook source '${entity.sourcePath}' must be a JSON object`);
    }
    return sha256(stableStringify(parsed));
  }

  if (entity.type === "settings") {
    const text = await fs.readFile(sourceAbs, "utf8");
    const provider = resolveSettingsProviderOrThrow(entity.id);
    const parsed = parseSettingsPayloadFromText(provider, text, entity.sourcePath);
    return sha256(stableStringify(parsed));
  }

  if (entity.type === "command") {
    const text = await fs.readFile(sourceAbs, "utf8");
    return sha256(text);
  }

  const skillDir = canonicalSkillDir(entity);
  const sidecars = new Set(Object.values(entity.overrides ?? {}).map((file) => path.posix.relative(skillDir, file)));
  const files = await loadSkillSourceHashes(path.join(cwd, skillDir), sidecars);
  return computeSkillSourceSha(files);
}

export async function loadSkillSourceHashes(
  skillRootAbs: string,
  sidecars = new Set<string>(),
): Promise<Array<{ path: string; sha256: string }>> {
  const files = await listFilesRecursively(skillRootAbs);
  const output: Array<{ path: string; sha256: string }> = [];

  for (const filePath of files) {
    const relativePath = normalizeRelativePath(path.relative(skillRootAbs, filePath).replace(/\\/g, "/"));
    if (isSkillOverrideFile(relativePath) || sidecars.has(relativePath)) {
      continue;
    }

    const content = await fs.readFile(filePath);
    output.push({ path: relativePath, sha256: sha256(content) });
  }

  output.sort((left, right) => left.path.localeCompare(right.path));
  return output;
}

function resolveSettingsProviderOrThrow(id: string): ProviderId {
  try {
    return providerIdSchema.parse(id);
  } catch {
    throw new Error(`Settings id must be one of: ${providerIdSchema.options.join(", ")}`);
  }
}

function parseSettingsPayloadFromText(provider: ProviderId, text: string, sourcePath: string): Record<string, unknown> {
  try {
    return provider === "codex" ? parseTomlAsRecord(text, TOML) : parseJsonAsRecord(text);
  } catch (error) {
    const format = provider === "codex" ? "TOML" : "JSON";
    throw new Error(
      `Settings source '${sourcePath}' is invalid ${format}: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }
}

function serializeSettingsPayload(provider: ProviderId, payload: Record<string, unknown>): string {
  if (provider === "codex") {
    return withSingleTrailingNewline(TOML.stringify(payload as unknown as TOML.JsonMap));
  }

  return stableStringify(payload);
}

export async function materializeFetchedEntity(
  cwd: string,
  entity: AgentsManifest["entities"][number],
  fetched: Awaited<ReturnType<typeof fetchEntityFromRegistry>>,
  force = false,
): Promise<void> {
  if (entity.type === "prompt_section" && fetched.type === "prompt_section") {
    const sourceAbs = path.join(cwd, entity.sourcePath);
    await ensureParentDir(sourceAbs);
    await fs.writeFile(sourceAbs, fetched.sourceText, "utf8");
    return;
  }

  if (entity.type === "mcp_config" && fetched.type === "mcp_config") {
    const sourceAbs = path.join(cwd, entity.sourcePath);
    await ensureParentDir(sourceAbs);
    await fs.writeFile(sourceAbs, stableStringify(fetched.sourceJson), "utf8");
    return;
  }

  if (entity.type === "hook" && fetched.type === "hook") {
    const sourceAbs = path.join(cwd, entity.sourcePath);
    await ensureParentDir(sourceAbs);
    await fs.writeFile(sourceAbs, stableStringify(fetched.sourceJson), "utf8");
    return;
  }

  if (entity.type === "subagent" && fetched.type === "subagent") {
    const sourceAbs = path.join(cwd, entity.sourcePath);
    await ensureParentDir(sourceAbs);
    await fs.writeFile(sourceAbs, fetched.sourceText, "utf8");
    return;
  }

  if (entity.type === "settings" && fetched.type === "settings") {
    const sourceAbs = path.join(cwd, entity.sourcePath);
    await ensureParentDir(sourceAbs);
    await fs.writeFile(sourceAbs, serializeSettingsPayload(fetched.provider, fetched.sourcePayload), "utf8");
    return;
  }

  if (entity.type === "command" && fetched.type === "command") {
    const sourceAbs = path.join(cwd, entity.sourcePath);
    await ensureParentDir(sourceAbs);
    await fs.writeFile(sourceAbs, fetched.sourceText, "utf8");
    return;
  }

  if (entity.type === "skill" && fetched.type === "skill") {
    await installSkillFiles(cwd, entity, fetched.files, { replace: true, refreshOverrides: force });
    return;
  }

  throw new Error(`Fetched entity type mismatch for ${entity.type}:${entity.id}`);
}

export async function addPromptSectionEntity(
  cwd: string,
  sectionId: string,
  options?: { registry?: string; sourceText?: string; target?: string },
): Promise<void> {
  validateEntityId(sectionId, "prompt_section");
  const paths = resolveHarnessPaths(cwd);
  const manifest = await readManifestOrThrow(paths);

  if (manifest.entities.some((entity) => entity.id === sectionId)) {
    throw new Error(`Entity id '${sectionId}' already exists`);
  }

  const sourcePath = defaultPromptSectionSourcePath(sectionId);
  const sourceAbs = path.join(cwd, sourcePath);

  if (await exists(sourceAbs)) {
    throw new Error(`Cannot add prompt-section because '${sourcePath}' already exists`);
  }

  let sourceText: string;
  let registryId: string;
  let importedSourceSha256: string | undefined;
  let registryRevision: RegistryRevision | undefined;

  if (options?.sourceText) {
    sourceText = options.sourceText;
    registryId = DEFAULT_REGISTRY_ID;
  } else {
    const registry = resolveEntityRegistrySelection(manifest, options?.registry);
    registryId = registry.id;

    if (registry.definition.type === "git") {
      const fetched = await fetchEntityFromRegistry(registry.id, registry.definition, "prompt_section", sectionId);
      if (fetched.type !== "prompt_section") {
        throw new Error(`REGISTRY_FETCH_FAILED: expected prompt-section from registry '${registry.id}'`);
      }
      sourceText = fetched.sourceText;
      importedSourceSha256 = fetched.importedSourceSha256;
      registryRevision = fetched.registryRevision;
    } else {
      sourceText = `---\nname: ${sectionId}\ndescription: Describe what this section contributes to the system prompt.\n---\n\n# ${sectionId}\n\nDescribe this part of the system prompt.\n`;
    }
  }

  await ensureParentDir(sourceAbs);
  await fs.writeFile(sourceAbs, sourceText, "utf8");

  const { overrides, overrideShaByProvider } = await ensureOverrideFiles(cwd, "prompt_section", sectionId);

  // Appended at the end; sortEntities keeps prompt-sections in insertion order (stable sort), so a
  // singly-added section composes at the bottom and preset-applied sections keep operation order.
  manifest.entities.push({
    id: sectionId,
    type: "prompt_section",
    registry: registryId,
    sourcePath,
    overrides,
    ...(options?.target ? { target: options.target } : {}),
    enabled: true,
  });
  manifest.entities = sortEntities(manifest.entities);

  await writeManifest(paths, manifest);
  await writeManagedSourceIndex(paths, manifest);
  await upsertLockEntityRecord(paths, manifest, {
    id: sectionId,
    type: "prompt_section",
    registry: registryId,
    sourceSha256: sha256(sourceText),
    overrideSha256ByProvider: overrideShaByProvider,
    importedSourceSha256,
    registryRevision,
  });
}

type SkillFile = { path: string; content: string; mode?: number; encoding?: "utf8" | "base64" };

type SkillEntity = Extract<AgentsManifest["entities"][number], { type: "skill" }>;

function canonicalSkillDir(entity: SkillEntity): string {
  validateEntityId(entity.id, "skill");
  const source = defaultSkillSourcePath(entity.id);
  if (entity.sourcePath !== source) throw new Error(`SKILL_SOURCE_INVALID: Expected '${source}'`);
  return path.posix.dirname(source);
}

const portableSkillPath = (file: string) => file.normalize("NFC").toLowerCase();

async function stageSkillFiles(
  cwd: string,
  skillDir: string,
  staged: string,
  incoming: readonly SkillFile[],
  localOverrides: Set<string>,
  {
    replaceExisting,
    registryOverrides,
    refreshOverrides,
  }: { replaceExisting: boolean; registryOverrides: Map<string, string>; refreshOverrides?: boolean },
) {
  const target = path.join(cwd, skillDir);
  // Redirecting a provider's override in the manifest opts out of its bundled default.
  const files = incoming.filter((file) => {
    const relative = normalizeRelativePath(file.path);
    const configuredOverride = registryOverrides.get(relative);
    return !configuredOverride || configuredOverride === path.posix.join(skillDir, relative);
  });
  // Filesystems differ in case and Unicode normalization. Reject two spellings of the same
  // component before writing either one, including directories containing user overrides.
  const spellings = new Map<string, string>();
  for (const file of [...localOverrides, ...files.map((entry) => normalizeRelativePath(entry.path))]) {
    const parts = file.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      const key = portableSkillPath(prefix);
      const prior = spellings.get(key);
      if (prior && prior !== prefix) throw new Error(`SKILL_IMPORT_RESERVED_PATH: '${prefix}' aliases '${prior}'`);
      spellings.set(key, prefix);
    }
  }
  const dirs: string[] = [];
  const oldFiles = new Set<string>();
  if (replaceExisting) {
    dirs.push(target);
    // A regular-file content hash cannot account for links or special files in the prior tree.
    for (const entry of await fs.readdir(target, { recursive: true, withFileTypes: true })) {
      const source = path.join(entry.parentPath, entry.name);
      if (entry.isDirectory()) dirs.push(source);
      else if (entry.isFile()) oldFiles.add(source);
      else throw new Error("Cannot replace a skill containing a link or special file: " + entry.name);
    }
  }
  const seededOverrides = new Set<string>();
  for (const file of files) {
    const rel = normalizeRelativePath(file.path);
    const registryOverride = registryOverrides.has(rel);
    const folded = portableSkillPath(rel);
    const reserved =
      [...localOverrides].some((override) => {
        const name = portableSkillPath(override);
        return folded === name || folded.startsWith(name + "/") || name.startsWith(folded + "/");
      }) || /^overrides\.[^.]+\.ya?ml(?:\/|$)/u.test(folded);
    if (reserved && !registryOverride) throw new Error("SKILL_IMPORT_RESERVED_PATH: " + rel);
    const previous = oldFiles.has(path.join(target, rel))
      ? await workspacePathStat(cwd, skillDir + "/" + rel)
      : undefined;
    if (previous && registryOverride && !refreshOverrides) continue;
    const dest = path.join(staged, rel);
    await ensureParentDir(dest);
    let mode = file.mode;
    if (previous) {
      // Preserve private read/write permissions. Updated scripts can execute for classes that
      // already had read or execute access to this file.
      const permittedExec = ((previous.mode & 0o444) >> 2) | (previous.mode & 0o111);
      mode = registryOverride
        ? previous.mode & 0o777
        : (previous.mode & 0o666) | ((file.mode ?? previous.mode) & permittedExec);
    }
    await fs.writeFile(dest, file.content, { encoding: file.encoding, mode, flag: "wx" });
    if (previous && mode !== undefined) await fs.chmod(dest, mode);
    else if (mode !== undefined && (mode & 0o111) !== 0) {
      const createdMode = (await fs.stat(dest)).mode;
      await fs.chmod(dest, (createdMode & 0o666) | (mode & 0o111));
    }
    if (registryOverride) seededOverrides.add(rel);
  }
  if (replaceExisting) {
    for (const rel of localOverrides) {
      if (seededOverrides.has(rel)) continue;
      const priorFile = await workspacePathStat(cwd, skillDir + "/" + rel);
      if (!priorFile) continue;
      if (!priorFile.isFile()) throw new Error("Invalid skill override file: " + rel);
      const dest = path.join(staged, rel);
      await ensureParentDir(dest);
      await fs.copyFile(path.join(target, rel), dest, fs.constants.COPYFILE_EXCL);
    }
    for (const dir of dirs.reverse()) {
      const dest = path.join(staged, path.relative(target, dir));
      if ((await exists(dest)) && (await fs.stat(dest)).isDirectory())
        await fs.chmod(dest, (await fs.stat(dir)).mode & 0o777);
    }
  }
}

async function installSkillFiles(
  cwd: string,
  entity: SkillEntity,
  files: readonly SkillFile[],
  options: { replace: boolean; refreshOverrides?: boolean; stateFiles?: string[]; commit?: () => Promise<void> },
): Promise<void> {
  const skillDir = canonicalSkillDir(entity);
  const target = path.join(cwd, skillDir);
  const current = await workspacePathStat(cwd, skillDir);
  if (current && (!options.replace || !current.isDirectory()))
    throw new Error("Skill destination already exists: " + skillDir);

  const localOverrides = new Set<string>();
  const registryOverrides = new Map<string, string>();
  const stateFiles = new Set(options.stateFiles);
  for (const provider of providerIdSchema.options) {
    const override = normalizeRelativePath(entityOverridePath(entity, provider));
    if (entity.registry !== DEFAULT_REGISTRY_ID)
      registryOverrides.set(path.posix.basename(defaultSkillOverridePath(entity.id, provider)), override);
    if (override.startsWith(skillDir + "/")) localOverrides.add(path.posix.relative(skillDir, override));
    else if (options.commit) stateFiles.add(override);
    else {
      const currentOverride = await workspacePathStat(cwd, override);
      if (currentOverride && !currentOverride.isFile()) throw new Error(`Invalid skill override file: ${override}`);
    }
  }

  const backups = ".harness/.backup";
  await workspacePathStat(cwd, backups);
  const backupsDir = path.join(cwd, backups);
  await fs.mkdir(backupsDir, { recursive: true });
  const scratch = await fs.mkdtemp(path.join(backupsDir, "skill-" + entity.id + "-"));
  const staged = path.join(scratch, "new");
  const prior = path.join(scratch, "previous");
  const savedState = new Map<string, string | undefined>();
  let priorMoved = false;
  let installed = false;
  let cleanup = true;
  try {
    await fs.writeFile(path.join(scratch, ".gitignore"), "*\n");
    await fs.mkdir(staged);
    await stageSkillFiles(cwd, skillDir, staged, files, localOverrides, {
      replaceExisting: !!current,
      registryOverrides,
      refreshOverrides: options.refreshOverrides,
    });
    for (const rel of stateFiles) {
      const stat = await workspacePathStat(cwd, rel);
      const saved = stat && path.join(scratch, "state", rel);
      if (saved) {
        if (!stat.isFile()) throw new Error("Expected a regular skill metadata file: " + rel);
        await ensureParentDir(saved);
        await fs.copyFile(path.join(cwd, rel), saved);
      }
      savedState.set(rel, saved);
    }
    if (current) {
      await fs.rename(target, prior);
      priorMoved = true;
    }
    await ensureParentDir(target);
    await fs.rename(staged, target);
    installed = true;
    await options.commit?.();
  } catch (error) {
    cleanup = false;
    if (installed) await fs.rename(target, staged);
    if (priorMoved) await fs.rename(prior, target);
    if (installed) {
      for (const [rel, saved] of savedState) {
        const dest = path.join(cwd, rel);
        if (saved) await fs.rename(saved, dest);
        else await fs.rm(dest, { force: true });
      }
    }
    cleanup = true;
    throw error;
  } finally {
    if (cleanup) await fs.rm(scratch, { recursive: true, force: true });
  }
}

export async function addSkillEntity(
  cwd: string,
  skillId: string,
  options?: {
    registry?: string;
    files?: SkillFile[];
    importMetadata?: string;
    replace?: boolean;
    target?: string;
  },
): Promise<void> {
  validateEntityId(skillId, "skill");
  const paths = resolveHarnessPaths(cwd);
  const manifest = await readManifestOrThrow(paths);

  const existing = manifest.entities.find((e) => e.type === "skill" && e.id === skillId);
  if (existing && !(options?.replace && options.files)) throw new Error("Skill '" + skillId + "' already exists");
  const sourcePath = defaultSkillSourcePath(skillId);
  if (existing && existing.sourcePath !== sourcePath)
    throw new Error("Unexpected skill source path: " + existing.sourcePath);

  let sourceSha256: string;
  let registryId: string;
  let importedSourceSha256: string | undefined;
  let registryRevision: RegistryRevision | undefined;
  let skillFiles: Array<{ path: string; content: string; mode?: number; encoding?: "utf8" | "base64"; sha256: string }>;

  if (options?.files) {
    skillFiles = options.files.map((file) => ({
      path: normalizeRelativePath(file.path),
      content: file.content,
      encoding: file.encoding,
      mode: file.mode,
      sha256: sha256(Buffer.from(file.content, file.encoding ?? "utf8")),
    }));
    sourceSha256 = computeSkillSourceSha(skillFiles.map((file) => ({ path: file.path, sha256: file.sha256 })));
    registryId = DEFAULT_REGISTRY_ID;
  } else {
    const registry = resolveEntityRegistrySelection(manifest, options?.registry);
    registryId = registry.id;

    if (registry.definition.type === "git") {
      const fetched = await fetchEntityFromRegistry(registry.id, registry.definition, "skill", skillId);
      if (fetched.type !== "skill") {
        throw new Error(`REGISTRY_FETCH_FAILED: expected skill '${skillId}' from registry '${registry.id}'`);
      }
      skillFiles = fetched.files.map((file) => ({
        path: file.path,
        content: file.content,
        encoding: file.encoding,
        mode: file.mode,
        sha256: file.sha256,
      }));
      sourceSha256 = fetched.importedSourceSha256;
      importedSourceSha256 = fetched.importedSourceSha256;
      registryRevision = fetched.registryRevision;
    } else {
      const content = `---\nname: ${skillId}\ndescription: Describe what this skill does.\n---\n\n# ${skillId}\n\nAdd usage guidance here.\n`;
      skillFiles = [
        {
          path: "SKILL.md",
          content,
          sha256: sha256(content),
        },
      ];
      sourceSha256 = computeSkillSourceSha(skillFiles.map((file) => ({ path: file.path, sha256: file.sha256 })));
    }
  }

  const entity: Extract<AgentsManifest["entities"][number], { type: "skill" }> = {
    enabled: true,
    ...existing,
    id: skillId,
    type: "skill",
    registry: registryId,
    sourcePath,
    ...(options?.target ? { target: options.target } : {}),
  };
  const metadataPath = defaultSkillImportMetadataPath(skillId);
  const stateFiles = [".harness/manifest.json", ".harness/managed-index.json", ".harness/manifest.lock.json"];
  if (options?.importMetadata) stateFiles.push(metadataPath);
  await installSkillFiles(cwd, entity, skillFiles, {
    replace: !!existing,
    stateFiles,
    commit: async () => {
      const { overrides, overrideShaByProvider } = await ensureOverrideFiles(cwd, "skill", skillId, entity.overrides);
      entity.overrides = overrides;
      manifest.entities = manifest.entities.filter((entry) => entry !== existing);
      manifest.entities.push(entity);
      manifest.entities = sortEntities(manifest.entities);

      await writeManifest(paths, manifest);
      await writeManagedSourceIndex(paths, manifest);
      await upsertLockEntityRecord(paths, manifest, {
        id: skillId,
        type: "skill",
        registry: registryId,
        sourceSha256,
        overrideSha256ByProvider: overrideShaByProvider,
        importedSourceSha256,
        registryRevision,
      });
      if (options?.importMetadata) await writeFileAtomic(path.join(cwd, metadataPath), options.importMetadata);
    },
  });
}

export async function addMcpEntity(
  cwd: string,
  configId: string,
  options?: { registry?: string; sourceJson?: Record<string, unknown>; target?: string },
): Promise<void> {
  validateEntityId(configId, "mcp_config");
  const paths = resolveHarnessPaths(cwd);
  const manifest = await readManifestOrThrow(paths);

  if (manifest.entities.some((entity) => entity.type === "mcp_config" && entity.id === configId)) {
    throw new Error(`MCP config '${configId}' already exists`);
  }

  const sourcePath = defaultMcpSourcePath(configId);
  const sourceAbs = path.join(cwd, sourcePath);
  if (await exists(sourceAbs)) {
    throw new Error(`Cannot add MCP config because '${sourcePath}' already exists`);
  }

  let sourceJson: Record<string, unknown>;
  let registryId: string;
  let importedSourceSha256: string | undefined;
  let registryRevision: RegistryRevision | undefined;

  if (options?.sourceJson) {
    sourceJson = options.sourceJson;
    registryId = DEFAULT_REGISTRY_ID;
  } else {
    const registry = resolveEntityRegistrySelection(manifest, options?.registry);
    registryId = registry.id;

    if (registry.definition.type === "git") {
      const fetched = await fetchEntityFromRegistry(registry.id, registry.definition, "mcp_config", configId);
      if (fetched.type !== "mcp_config") {
        throw new Error(`REGISTRY_FETCH_FAILED: expected mcp config '${configId}' from registry '${registry.id}'`);
      }
      sourceJson = fetched.sourceJson;
      importedSourceSha256 = fetched.importedSourceSha256;
      registryRevision = fetched.registryRevision;
    } else {
      sourceJson = {
        servers: {
          [configId]: {
            command: "echo",
            args: ["configure-this-mcp-server"],
          },
        },
      };
    }
  }

  const sourceContent = stableStringify(sourceJson);
  await ensureParentDir(sourceAbs);
  await fs.writeFile(sourceAbs, sourceContent, "utf8");

  const { overrides, overrideShaByProvider } = await ensureOverrideFiles(cwd, "mcp_config", configId);

  manifest.entities.push({
    id: configId,
    type: "mcp_config",
    registry: registryId,
    sourcePath,
    overrides,
    ...(options?.target ? { target: options.target } : {}),
    enabled: true,
  });
  manifest.entities = sortEntities(manifest.entities);

  await writeManifest(paths, manifest);
  await writeManagedSourceIndex(paths, manifest);
  await upsertLockEntityRecord(paths, manifest, {
    id: configId,
    type: "mcp_config",
    registry: registryId,
    sourceSha256: sha256(stableStringify(sourceJson)),
    overrideSha256ByProvider: overrideShaByProvider,
    importedSourceSha256,
    registryRevision,
  });
}

export async function addSubagentEntity(
  cwd: string,
  subagentId: string,
  options?: { registry?: string; sourceText?: string; target?: string },
): Promise<void> {
  validateEntityId(subagentId, "subagent");
  const paths = resolveHarnessPaths(cwd);
  const manifest = await readManifestOrThrow(paths);

  if (manifest.entities.some((entity) => entity.type === "subagent" && entity.id === subagentId)) {
    throw new Error(`Subagent '${subagentId}' already exists`);
  }

  const sourcePath = defaultSubagentSourcePath(subagentId);
  const sourceAbs = path.join(cwd, sourcePath);
  if (await exists(sourceAbs)) {
    throw new Error(`Cannot add subagent because '${sourcePath}' already exists`);
  }

  let sourceText: string;
  let registryId: string;
  let importedSourceSha256: string | undefined;
  let registryRevision: RegistryRevision | undefined;

  if (options?.sourceText) {
    sourceText = options.sourceText;
    registryId = DEFAULT_REGISTRY_ID;
  } else {
    const registry = resolveEntityRegistrySelection(manifest, options?.registry);
    registryId = registry.id;

    if (registry.definition.type === "git") {
      const fetched = await fetchEntityFromRegistry(registry.id, registry.definition, "subagent", subagentId);
      if (fetched.type !== "subagent") {
        throw new Error(`REGISTRY_FETCH_FAILED: expected subagent '${subagentId}' from registry '${registry.id}'`);
      }
      sourceText = fetched.sourceText;
      importedSourceSha256 = fetched.importedSourceSha256;
      registryRevision = fetched.registryRevision;
    } else {
      sourceText =
        `---\nname: ${subagentId}\ndescription: Describe what this subagent does.\n---\n\n` +
        `You are the ${subagentId} subagent.\n\nAdd instructions here.\n`;
    }
  }

  await ensureParentDir(sourceAbs);
  await fs.writeFile(sourceAbs, sourceText, "utf8");

  const { overrides, overrideShaByProvider } = await ensureOverrideFiles(cwd, "subagent", subagentId);

  manifest.entities.push({
    id: subagentId,
    type: "subagent",
    registry: registryId,
    sourcePath,
    overrides,
    ...(options?.target ? { target: options.target } : {}),
    enabled: true,
  });
  manifest.entities = sortEntities(manifest.entities);

  await writeManifest(paths, manifest);
  await writeManagedSourceIndex(paths, manifest);
  await upsertLockEntityRecord(paths, manifest, {
    id: subagentId,
    type: "subagent",
    registry: registryId,
    sourceSha256: sha256(sourceText),
    overrideSha256ByProvider: overrideShaByProvider,
    importedSourceSha256,
    registryRevision,
  });
}

export async function addHookEntity(
  cwd: string,
  hookId: string,
  options?: { registry?: string; sourceJson?: Record<string, unknown>; target?: string },
): Promise<void> {
  validateEntityId(hookId, "hook");
  const paths = resolveHarnessPaths(cwd);
  const manifest = await readManifestOrThrow(paths);

  if (manifest.entities.some((entity) => entity.type === "hook" && entity.id === hookId)) {
    throw new Error(`Hook '${hookId}' already exists`);
  }

  const sourcePath = defaultHookSourcePath(hookId);
  const sourceAbs = path.join(cwd, sourcePath);
  if (await exists(sourceAbs)) {
    throw new Error(`Cannot add hook because '${sourcePath}' already exists`);
  }

  let sourceJson: Record<string, unknown>;
  let registryId: string;
  let importedSourceSha256: string | undefined;
  let registryRevision: RegistryRevision | undefined;

  if (options?.sourceJson) {
    sourceJson = options.sourceJson;
    registryId = DEFAULT_REGISTRY_ID;
  } else {
    const registry = resolveEntityRegistrySelection(manifest, options?.registry);
    registryId = registry.id;

    if (registry.definition.type === "git") {
      const fetched = await fetchEntityFromRegistry(registry.id, registry.definition, "hook", hookId);
      if (fetched.type !== "hook") {
        throw new Error(`REGISTRY_FETCH_FAILED: expected hook '${hookId}' from registry '${registry.id}'`);
      }
      sourceJson = fetched.sourceJson;
      importedSourceSha256 = fetched.importedSourceSha256;
      registryRevision = fetched.registryRevision;
    } else {
      sourceJson = {
        mode: "best_effort",
        events: {
          pre_tool_use: [
            {
              type: "command",
              command: "echo 'replace-with-hook-command'",
            },
          ],
        },
      };
    }
  }

  const sourceContent = stableStringify(sourceJson);
  await ensureParentDir(sourceAbs);
  await fs.writeFile(sourceAbs, sourceContent, "utf8");

  const { overrides, overrideShaByProvider } = await ensureOverrideFiles(cwd, "hook", hookId);

  manifest.entities.push({
    id: hookId,
    type: "hook",
    registry: registryId,
    sourcePath,
    overrides,
    ...(options?.target ? { target: options.target } : {}),
    enabled: true,
  });
  manifest.entities = sortEntities(manifest.entities);

  await writeManifest(paths, manifest);
  await writeManagedSourceIndex(paths, manifest);
  await upsertLockEntityRecord(paths, manifest, {
    id: hookId,
    type: "hook",
    registry: registryId,
    sourceSha256: sha256(stableStringify(sourceJson)),
    overrideSha256ByProvider: overrideShaByProvider,
    importedSourceSha256,
    registryRevision,
  });
}

export async function addSettingsEntity(
  cwd: string,
  provider: ProviderId,
  options?: { registry?: string; sourcePayload?: Record<string, unknown> },
): Promise<void> {
  const settingsProvider = providerIdSchema.parse(provider);
  const paths = resolveHarnessPaths(cwd);
  const manifest = await readManifestOrThrow(paths);

  if (manifest.entities.some((entity) => entity.type === "settings" && entity.id === settingsProvider)) {
    throw new Error(`Settings '${settingsProvider}' already exists`);
  }

  const sourcePath = defaultSettingsSourcePath(settingsProvider);
  const sourceAbs = path.join(cwd, sourcePath);
  if (await exists(sourceAbs)) {
    throw new Error(`Cannot add settings because '${sourcePath}' already exists`);
  }

  let sourcePayload: Record<string, unknown>;
  let registryId: string;
  let importedSourceSha256: string | undefined;
  let registryRevision: RegistryRevision | undefined;

  if (options?.sourcePayload) {
    sourcePayload = options.sourcePayload;
    registryId = DEFAULT_REGISTRY_ID;
  } else {
    const registry = resolveEntityRegistrySelection(manifest, options?.registry);
    registryId = registry.id;
    sourcePayload = {};

    if (registry.definition.type === "git") {
      const fetched = await fetchEntityFromRegistry(registry.id, registry.definition, "settings", settingsProvider);
      if (fetched.type !== "settings") {
        throw new Error(
          `REGISTRY_FETCH_FAILED: expected settings '${settingsProvider}' from registry '${registry.id}'`,
        );
      }
      sourcePayload = fetched.sourcePayload;
      importedSourceSha256 = fetched.importedSourceSha256;
      registryRevision = fetched.registryRevision;
    }
  }

  const sourceContent = serializeSettingsPayload(settingsProvider, sourcePayload);
  await ensureParentDir(sourceAbs);
  await fs.writeFile(sourceAbs, sourceContent, "utf8");

  manifest.entities.push({
    id: settingsProvider,
    type: "settings",
    registry: registryId,
    sourcePath,
    enabled: true,
  });
  manifest.entities = sortEntities(manifest.entities);

  await writeManifest(paths, manifest);
  await writeManagedSourceIndex(paths, manifest);
  await upsertLockEntityRecord(paths, manifest, {
    id: settingsProvider,
    type: "settings",
    registry: registryId,
    sourceSha256: sha256(sourceContent),
    overrideSha256ByProvider: {},
    importedSourceSha256,
    registryRevision,
  });
}

export async function addCommandEntity(
  cwd: string,
  commandId: string,
  options?: { registry?: string; sourceText?: string; target?: string },
): Promise<void> {
  validateEntityId(commandId, "command");
  const paths = resolveHarnessPaths(cwd);
  const manifest = await readManifestOrThrow(paths);

  if (manifest.entities.some((entity) => entity.type === "command" && entity.id === commandId)) {
    throw new Error(`Command '${commandId}' already exists`);
  }

  const sourcePath = defaultCommandSourcePath(commandId);
  const sourceAbs = path.join(cwd, sourcePath);
  if (await exists(sourceAbs)) {
    throw new Error(`Cannot add command because '${sourcePath}' already exists`);
  }

  let sourceText: string;
  let registryId: string;
  let importedSourceSha256: string | undefined;
  let registryRevision: RegistryRevision | undefined;

  if (options?.sourceText) {
    sourceText = options.sourceText;
    registryId = DEFAULT_REGISTRY_ID;
  } else {
    const registry = resolveEntityRegistrySelection(manifest, options?.registry);
    registryId = registry.id;

    if (registry.definition.type === "git") {
      const fetched = await fetchEntityFromRegistry(registry.id, registry.definition, "command", commandId);
      if (fetched.type !== "command") {
        throw new Error(`REGISTRY_FETCH_FAILED: expected command '${commandId}' from registry '${registry.id}'`);
      }
      sourceText = fetched.sourceText;
      importedSourceSha256 = fetched.importedSourceSha256;
      registryRevision = fetched.registryRevision;
    } else {
      sourceText = `---\ndescription: "Describe what this command does"\n---\n\n# ${commandId}\n\nDescribe the task here. Use $ARGUMENTS to reference arguments passed to this command.\n`;
    }
  }

  await ensureParentDir(sourceAbs);
  await fs.writeFile(sourceAbs, sourceText, "utf8");

  const { overrides, overrideShaByProvider } = await ensureOverrideFiles(cwd, "command", commandId);

  manifest.entities.push({
    id: commandId,
    type: "command",
    registry: registryId,
    sourcePath,
    overrides,
    ...(options?.target ? { target: options.target } : {}),
    enabled: true,
  });
  manifest.entities = sortEntities(manifest.entities);

  await writeManifest(paths, manifest);
  await writeManagedSourceIndex(paths, manifest);
  await upsertLockEntityRecord(paths, manifest, {
    id: commandId,
    type: "command",
    registry: registryId,
    sourceSha256: sha256(sourceText),
    overrideSha256ByProvider: overrideShaByProvider,
    importedSourceSha256,
    registryRevision,
  });
}

export async function pullRegistryEntities(
  cwd: string,
  options?: {
    entityType?: CliEntityType;
    id?: string;
    registry?: string;
    force?: boolean;
  },
): Promise<RegistryPullResult> {
  const paths = resolveHarnessPaths(cwd);
  const manifest = await readManifestOrThrow(paths);

  if ((options?.entityType && !options.id) || (!options?.entityType && options?.id)) {
    throw new Error("registry pull requires both <entity-type> and <id> when targeting a specific entity");
  }

  if (options?.entityType && !CLI_ENTITY_TYPES.includes(options.entityType)) {
    throw new Error(`entity-type must be one of: ${CLI_ENTITY_TYPES.join(", ")}`);
  }

  const targetRegistryId = options?.registry ? registryIdFromInput(options.registry) : undefined;

  if (targetRegistryId && !manifest.registries.entries[targetRegistryId]) {
    throw new Error(`REGISTRY_NOT_FOUND: registry '${targetRegistryId}' is not configured`);
  }

  let targets = manifest.entities.filter((entity) => entity.registry !== DEFAULT_REGISTRY_ID);

  if (targetRegistryId) {
    targets = targets.filter((entity) => entity.registry === targetRegistryId);
  }

  if (options?.entityType && options.id) {
    const targetType = CLI_ENTITY_TO_MANIFEST_ENTITY[options.entityType];
    targets = targets.filter((entity) => entity.type === targetType && entity.id === options.id);
  }

  if (targets.length === 0) {
    return { updatedEntities: [] };
  }

  const lock = await readLockOrDefault(paths, manifest);
  const plannedUpdates: Array<{
    entity: AgentsManifest["entities"][number];
    fetched: Awaited<ReturnType<typeof fetchEntityFromRegistry>>;
  }> = [];

  for (const entity of sortEntities(targets)) {
    const registryDef = manifest.registries.entries[entity.registry];
    if (!registryDef || registryDef.type !== "git") {
      continue;
    }

    const fetched = await fetchEntityFromRegistry(entity.registry, registryDef, entity.type, entity.id);
    const currentSourceSha = await readCurrentSourceSha(cwd, entity);
    const existingLockRecord = lock.entities.find((record) => record.type === entity.type && record.id === entity.id);

    if (
      existingLockRecord?.importedSourceSha256 &&
      currentSourceSha !== existingLockRecord.importedSourceSha256 &&
      options?.force !== true
    ) {
      throw new Error(
        `REGISTRY_PULL_CONFLICT: ${entity.type} '${entity.id}' has local changes. Re-run with --force to overwrite.`,
      );
    }

    plannedUpdates.push({ entity, fetched });
  }

  if (plannedUpdates.length === 0) {
    return { updatedEntities: [] };
  }

  const updatedEntities: RegistryPullResult["updatedEntities"] = [];
  let manifestMutated = false;

  for (const planned of plannedUpdates) {
    const { entity, fetched } = planned;
    await materializeFetchedEntity(cwd, entity, fetched, options?.force);

    let overrideShaByProvider: Partial<Record<ProviderId, string>> = {};
    if (entity.type !== "settings") {
      const ensuredOverrides = await ensureOverrideFiles(cwd, entity.type, entity.id, entity.overrides);
      entity.overrides = ensuredOverrides.overrides;
      overrideShaByProvider = ensuredOverrides.overrideShaByProvider;
      manifestMutated = true;
    }

    const sourceSha256ForLock =
      entity.type === "settings" && fetched.type === "settings"
        ? sha256(serializeSettingsPayload(fetched.provider, fetched.sourcePayload))
        : fetched.importedSourceSha256;

    setLockEntityRecord(lock, {
      id: entity.id,
      type: entity.type,
      registry: entity.registry,
      sourceSha256: sourceSha256ForLock,
      overrideSha256ByProvider: overrideShaByProvider,
      importedSourceSha256: fetched.importedSourceSha256,
      registryRevision: fetched.registryRevision,
    });

    updatedEntities.push({
      type: manifestEntityTypeToCliEntityType(entity.type),
      id: entity.id,
    });
  }

  if (manifestMutated) {
    manifest.entities = sortEntities(manifest.entities);
    await writeManifest(paths, manifest);
  }
  if (updatedEntities.length === 0) {
    return { updatedEntities };
  }
  await writeManagedSourceIndex(paths, manifest);
  lock.generatedAt = nowIso();
  lock.manifestFingerprint = sha256(JSON.stringify(manifest));
  await writeLock(paths, lock);

  return { updatedEntities };
}

export async function removeEntity(
  cwd: string,
  entityTypeArg: CliEntityType,
  id: string,
  deleteSource: boolean,
): Promise<RemoveResult> {
  const paths = resolveHarnessPaths(cwd);
  const manifest = await readManifestOrThrow(paths);

  const entityType: EntityType = CLI_ENTITY_TO_MANIFEST_ENTITY[entityTypeArg];

  const entityIndex = manifest.entities.findIndex((entity) => entity.type === entityType && entity.id === id);

  if (entityIndex === -1) {
    throw new Error(`Could not find ${entityTypeArg} entity '${id}'`);
  }

  const [entity] = manifest.entities.splice(entityIndex, 1);
  if (!entity) {
    throw new Error(`Could not find ${entityTypeArg} entity '${id}'`);
  }

  if (deleteSource) {
    await removeIfExists(path.join(cwd, normalizeRelativePath(entity.sourcePath)));
    for (const provider of providerIdSchema.options) {
      const overridePath = entityOverridePath(entity, provider);
      if (overridePath) {
        await fs.rm(path.join(cwd, normalizeRelativePath(overridePath)), { force: true });
      }
    }

    if (entity.type === "skill") {
      await removeIfExists(path.join(cwd, `.harness/src/skills/${entity.id}`));
      await removeIfExists(path.join(cwd, defaultSkillImportMetadataPath(entity.id)));
    }

    if (entity.type === "prompt_section") {
      await removeIfExists(path.join(cwd, `.harness/src/prompt-sections/${entity.id}`));
    }
  }

  manifest.entities = sortEntities(manifest.entities);

  await writeManifest(paths, manifest);
  await writeManagedSourceIndex(paths, manifest);
  await removeLockEntityRecord(paths, manifest, entity.type, entity.id);

  return {
    entityType: entityTypeArg,
    id: entity.id,
  };
}
