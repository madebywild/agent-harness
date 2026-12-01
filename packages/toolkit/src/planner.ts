import fs from "node:fs/promises";
import path from "node:path";
import type { ManagedIndex, ManifestLock, ProviderId } from "@madebywild/agent-harness-manifest";
import { LATEST_VERSION_BY_KIND } from "@madebywild/agent-harness-manifest";
import { entityOverridePath, type HarnessPaths } from "./paths.js";
import { readPendingOutputs } from "./pending-outputs.js";
import { buildBuiltinAdapters } from "./providers.js";
import type { Diagnostic, InternalPlanResult, LoadResult, Operation, RenderedArtifact } from "./types.js";
import { deepEqual, normalizeRelativePath, nowIso, readOutput, sha256, uniqSorted } from "./utils.js";

interface DesiredArtifact {
  mode?: number;
  path: string;
  provider: ProviderId;
  content: Buffer;
  providers: ProviderId[];
  sharedNativePath?: boolean;
  ownerEntityIds: string[];
}

export async function buildPlan(
  paths: HarnessPaths,
  loaded: LoadResult,
  previousLock: ManifestLock | null,
): Promise<InternalPlanResult> {
  const diagnostics: Diagnostic[] = [...loaded.diagnostics];

  const skillFilesByEntity = new Map(loaded.skills.map((skill) => [skill.entity.id, skill.filesWithContent] as const));

  const adapters = buildBuiltinAdapters(skillFilesByEntity);
  const artifacts: RenderedArtifact[] = [];

  const enabledProviders = [...loaded.manifest.providers.enabled].sort((left, right) => left.localeCompare(right));

  for (const provider of enabledProviders) {
    const adapter = adapters[provider];
    const hooks = loaded.hooks.map(({ canonical }) => ({
      ...canonical,
      onUnsupported: (capability: string) => {
        diagnostics.push({
          severity: "warning",
          code: "HOOK_PROJECTION_SKIPPED",
          entityId: canonical.id,
          provider,
          message: "Skipped unsupported " + capability,
        });
      },
    }));
    const providerSettings = loaded.settings.find((entry) => entry.canonical.provider === provider);

    // Prompt-sections compose into a single system-prompt artifact per output path; the adapter
    // orders and merges every enabled section it is handed.
    if (adapter.renderPromptSections) {
      try {
        const overrideByEntity = new Map(
          loaded.promptSections.map(
            (section) => [section.entity.id, section.overrideByProvider.get(provider)] as const,
          ),
        );
        artifacts.push(
          ...(await adapter.renderPromptSections(
            loaded.promptSections.map((section) => section.canonical),
            overrideByEntity,
          )),
        );
      } catch (error) {
        diagnostics.push({
          code: "PROMPT_RENDER_FAILED",
          severity: "error",
          message: error instanceof Error ? error.message : "Prompt render failed",
          provider,
        });
      }
    }

    for (const skill of loaded.skills) {
      if (!adapter.renderSkill) {
        continue;
      }

      try {
        artifacts.push(...(await adapter.renderSkill(skill.canonical, skill.overrideByProvider.get(provider))));
      } catch (error) {
        diagnostics.push({
          code: "SKILL_RENDER_FAILED",
          severity: "error",
          message: error instanceof Error ? error.message : "Skill render failed",
          entityId: skill.entity.id,
          provider,
        });
      }
    }

    if (adapter.renderProviderState) {
      try {
        const mcpOverrideByEntity = new Map(
          loaded.mcps.map((mcp) => [mcp.entity.id, mcp.overrideByProvider.get(provider)] as const),
        );
        const subagentOverrideByEntity = new Map(
          loaded.subagents.map((subagent) => [subagent.entity.id, subagent.overrideByProvider.get(provider)] as const),
        );
        const hookOverrideByEntity = new Map(
          loaded.hooks.map((hook) => [hook.entity.id, hook.overrideByProvider.get(provider)] as const),
        );
        artifacts.push(
          ...(await adapter.renderProviderState({
            mcps: loaded.mcps.map((mcp) => mcp.canonical),
            mcpOverrideByEntity,
            subagents: loaded.subagents.map((subagent) => subagent.canonical),
            subagentOverrideByEntity,
            hooks,
            hookOverrideByEntity,
            settings: providerSettings?.canonical,
          })),
        );
      } catch (error) {
        const parsed = parseCodedError(error);
        diagnostics.push({
          code: parsed?.code ?? "MCP_RENDER_FAILED",
          severity: "error",
          message: parsed?.message ?? (error instanceof Error ? error.message : "Provider state render failed"),
          entityId: parsed?.entityId,
          provider,
        });
      }
    } else if (adapter.renderMcp) {
      try {
        const overrideByEntity = new Map(
          loaded.mcps.map((mcp) => [mcp.entity.id, mcp.overrideByProvider.get(provider)] as const),
        );
        artifacts.push(
          ...(await adapter.renderMcp(
            loaded.mcps.map((mcp) => mcp.canonical),
            overrideByEntity,
          )),
        );
      } catch (error) {
        diagnostics.push({
          code: "MCP_RENDER_FAILED",
          severity: "error",
          message: error instanceof Error ? error.message : "MCP render failed",
          provider,
        });
      }
    }

    if (providerSettings && adapter.renderSettings) {
      try {
        artifacts.push(...(await adapter.renderSettings(providerSettings.canonical)));
      } catch (error) {
        diagnostics.push({
          code: "SETTINGS_RENDER_FAILED",
          severity: "error",
          message: error instanceof Error ? error.message : "Settings render failed",
          entityId: providerSettings.entity.id,
          provider,
        });
      }
    }

    if (adapter.renderHooks) {
      try {
        const hookOverrideByEntity = new Map(
          loaded.hooks.map((hook) => [hook.entity.id, hook.overrideByProvider.get(provider)] as const),
        );
        artifacts.push(...(await adapter.renderHooks(hooks, hookOverrideByEntity)));
      } catch (error) {
        const parsed = parseCodedError(error);
        diagnostics.push({
          code: parsed?.code ?? "HOOK_RENDER_FAILED",
          severity: "error",
          message: parsed?.message ?? (error instanceof Error ? error.message : "Hook render failed"),
          entityId: parsed?.entityId,
          provider,
        });
      }
    }

    for (const subagent of loaded.subagents) {
      if (!adapter.renderSubagent) {
        continue;
      }

      try {
        artifacts.push(
          ...(await adapter.renderSubagent(subagent.canonical, subagent.overrideByProvider.get(provider))),
        );
      } catch (error) {
        diagnostics.push({
          code: "SUBAGENT_RENDER_FAILED",
          severity: "error",
          message: error instanceof Error ? error.message : "Subagent render failed",
          path:
            subagent.overrideByProvider.get(provider)?.options || subagent.overrideByProvider.get(provider)?.targetPath
              ? entityOverridePath(subagent.entity, provider)
              : subagent.entity.sourcePath,
          entityId: subagent.entity.id,
          provider,
        });
      }
    }

    for (const command of loaded.commands) {
      if (!adapter.renderCommand) {
        continue;
      }

      try {
        artifacts.push(...(await adapter.renderCommand(command.canonical, command.overrideByProvider.get(provider))));
      } catch (error) {
        diagnostics.push({
          code: "COMMAND_RENDER_FAILED",
          severity: "error",
          message: error instanceof Error ? error.message : "Command render failed",
          entityId: command.entity.id,
          provider,
        });
      }
    }
  }

  const desiredByPath = new Map<string, DesiredArtifact>();

  function reservedOutput(output: string): boolean {
    if (!output.split("/").some((part) => [".harness", ".git"].includes(part.toLowerCase()))) return false;
    diagnostics.push({
      code: "OUTPUT_PATH_RESERVED",
      severity: "error",
      path: output,
      message: "Provider artifacts cannot write into harness or Git metadata directories.",
    });
    return true;
  }

  for (const artifact of artifacts) {
    const normalizedPath = normalizeRelativePath(artifact.path);
    if (reservedOutput(normalizedPath)) continue;
    const ownerEntityIds = uniqSorted(
      artifact.ownerEntityId
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
    );
    const bytes = Buffer.from(artifact.content, artifact.encoding ?? "utf8");
    const existing = desiredByPath.get(normalizedPath);

    if (!existing) {
      desiredByPath.set(normalizedPath, {
        path: normalizedPath,
        provider: artifact.provider,
        content: bytes,
        mode: artifact.mode,
        providers: [artifact.provider],
        sharedNativePath: artifact.sharedNativePath,
        ownerEntityIds,
      });
      continue;
    }

    if (
      existing.provider === artifact.provider ||
      !existing.sharedNativePath ||
      !artifact.sharedNativePath ||
      !deepEqual(existing.ownerEntityIds, ownerEntityIds)
    ) {
      diagnostics.push({
        code: "OUTPUT_PATH_COLLISION",
        severity: "error",
        message: `Multiple artifacts target the same output path '${normalizedPath}' (${existing.provider}, ${artifact.provider})`,
        path: normalizedPath,
        provider: artifact.provider,
      });
      continue;
    }

    if (!existing.content.equals(bytes) || existing.mode !== artifact.mode) {
      diagnostics.push({
        code: "OUTPUT_PATH_COLLISION",
        severity: "error",
        message: `Multiple artifacts generated different content for '${normalizedPath}'`,
        path: normalizedPath,
        provider: artifact.provider,
      });
      continue;
    }

    existing.providers.push(artifact.provider);
  }

  if (enabledProviders.includes("codex") && enabledProviders.includes("antigravity")) {
    for (const artifact of desiredByPath.values()) {
      if (artifact.sharedNativePath && artifact.providers.length !== 2)
        diagnostics.push({
          severity: "error",
          code: "SHARED_OUTPUT_VISIBILITY",
          path: artifact.path,
          message:
            "Both enabled providers discover this native path. Align their projections or choose separate instruction paths.",
        });
    }
  }

  const operations: Operation[] = [];
  const previousOutputs = new Map(previousLock?.outputs.map((output) => [normalizeRelativePath(output.path), output]));
  // A killed apply may already have published some of its exclusively created files.
  const pending = await readPendingOutputs(paths);
  for (const [artifactPath, artifact] of [...desiredByPath.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const existingText = await readOutput(paths.root, artifactPath);

    if (existingText === null) {
      operations.push({
        type: "create",
        path: artifactPath,
        provider: artifact.provider,
        reason: "generated artifact missing",
      });
      continue;
    }

    const previous = previousOutputs.get(artifactPath);
    const currentHash = sha256(existingText);
    const resumed = pending.get(artifactPath) === currentHash;
    if (!previous && !resumed) {
      diagnostics.push({
        code: "OUTPUT_COLLISION_UNMANAGED",
        severity: "error",
        message: `Target '${artifactPath}' already exists but is not managed by harness`,
        path: artifactPath,
        provider: artifact.provider,
        hint: "Move the existing file aside or import it before applying.",
      });
      continue;
    }

    const contentMatches = existingText.equals(artifact.content);
    if (
      previous &&
      !resumed &&
      !contentMatches &&
      currentHash !== previous.contentSha256 &&
      (sha256(artifact.content) !== previous.contentSha256 ||
        previous.ownerEntityIds.some((id) => !artifact.ownerEntityIds.includes(id)) ||
        previous.providers.some((provider) => !artifact.providers.includes(provider)))
    ) {
      diagnostics.push({
        severity: "error",
        code: "STALE_OUTPUT_MODIFIED",
        path: artifactPath,
        message: "Local edits conflict with a changed projection or output ownership.",
        hint: "Preserve your edits in the source or move the edited file aside before applying.",
      });
      continue;
    }
    const executionMatches =
      artifact.mode === undefined ||
      ((await fs.stat(path.join(paths.root, artifactPath))).mode & 0o111) === (artifact.mode & 0o111);
    if (contentMatches && executionMatches) {
      operations.push({
        type: "noop",
        path: artifactPath,
        provider: artifact.provider,
        reason: "already up to date",
      });
    } else {
      operations.push({
        type: "update",
        path: artifactPath,
        provider: artifact.provider,
        reason: "content drift or source changed",
        expectedSha256: currentHash,
      });
    }
  }

  for (const stalePath of [...new Set([...previousOutputs.keys(), ...pending.keys()])].sort((left, right) =>
    left.localeCompare(right),
  )) {
    if (!desiredByPath.has(stalePath) && !reservedOutput(stalePath)) {
      const current = await readOutput(paths.root, stalePath);
      if (!current) continue;
      const currentHash = sha256(current);
      if (currentHash !== previousOutputs.get(stalePath)?.contentSha256 && currentHash !== pending.get(stalePath)) {
        diagnostics.push({
          code: "STALE_OUTPUT_MODIFIED",
          severity: "error",
          path: stalePath,
          message:
            "Stale output differs from the last applied file. Preserve your edits and move it aside before applying.",
        });
        continue;
      }
      operations.push({
        type: "delete",
        path: stalePath,
        reason: "stale managed artifact",
        expectedSha256: currentHash,
      });
    }
  }

  const manifestFingerprint = sha256(JSON.stringify(loaded.manifest));
  const previousEntityByKey = new Map<string, ManifestLock["entities"][number]>();
  if (previousLock) {
    for (const record of previousLock.entities) {
      previousEntityByKey.set(`${record.type}:${record.id}`, record);
    }
  }

  const entityRecords = [
    ...loaded.promptSections.map((section) => ({
      id: section.entity.id,
      type: section.entity.type,
      registry: section.entity.registry,
      sourceSha256: section.sourceSha256,
      overrideSha256ByProvider: section.overrideShaByProvider,
      ...resolvePriorRegistryProvenance(
        previousEntityByKey.get(`${section.entity.type}:${section.entity.id}`),
        section.entity.registry,
      ),
    })),
    ...loaded.skills.map((skill) => ({
      id: skill.entity.id,
      type: skill.entity.type,
      registry: skill.entity.registry,
      sourceSha256: skill.sourceSha256,
      overrideSha256ByProvider: skill.overrideShaByProvider,
      ...resolvePriorRegistryProvenance(
        previousEntityByKey.get(`${skill.entity.type}:${skill.entity.id}`),
        skill.entity.registry,
      ),
    })),
    ...loaded.mcps.map((mcp) => ({
      id: mcp.entity.id,
      type: mcp.entity.type,
      registry: mcp.entity.registry,
      sourceSha256: mcp.sourceSha256,
      overrideSha256ByProvider: mcp.overrideShaByProvider,
      ...resolvePriorRegistryProvenance(
        previousEntityByKey.get(`${mcp.entity.type}:${mcp.entity.id}`),
        mcp.entity.registry,
      ),
    })),
    ...loaded.subagents.map((subagent) => ({
      id: subagent.entity.id,
      type: subagent.entity.type,
      registry: subagent.entity.registry,
      sourceSha256: subagent.sourceSha256,
      overrideSha256ByProvider: subagent.overrideShaByProvider,
      ...resolvePriorRegistryProvenance(
        previousEntityByKey.get(`${subagent.entity.type}:${subagent.entity.id}`),
        subagent.entity.registry,
      ),
    })),
    ...loaded.hooks.map((hook) => ({
      id: hook.entity.id,
      type: hook.entity.type,
      registry: hook.entity.registry,
      sourceSha256: hook.sourceSha256,
      overrideSha256ByProvider: hook.overrideShaByProvider,
      ...resolvePriorRegistryProvenance(
        previousEntityByKey.get(`${hook.entity.type}:${hook.entity.id}`),
        hook.entity.registry,
      ),
    })),
    ...loaded.settings.map((settings) => ({
      id: settings.entity.id,
      type: settings.entity.type,
      registry: settings.entity.registry,
      sourceSha256: settings.sourceSha256,
      overrideSha256ByProvider: {},
      ...resolvePriorRegistryProvenance(
        previousEntityByKey.get(`${settings.entity.type}:${settings.entity.id}`),
        settings.entity.registry,
      ),
    })),
    ...loaded.commands.map((command) => ({
      id: command.entity.id,
      type: command.entity.type,
      registry: command.entity.registry,
      sourceSha256: command.sourceSha256,
      overrideSha256ByProvider: command.overrideShaByProvider,
      ...resolvePriorRegistryProvenance(
        previousEntityByKey.get(`${command.entity.type}:${command.entity.id}`),
        command.entity.registry,
      ),
    })),
  ].sort((left, right) => {
    const byType = left.type.localeCompare(right.type);
    if (byType !== 0) {
      return byType;
    }
    return left.id.localeCompare(right.id);
  });

  const outputRecords = [...desiredByPath.values()]
    .map((artifact) => ({
      path: artifact.path,
      providers: artifact.providers,
      contentSha256: sha256(artifact.content),
      ownerEntityIds: artifact.ownerEntityIds,
    }))
    .sort((left, right) => left.path.localeCompare(right.path));

  const semanticLockPayload = {
    version: LATEST_VERSION_BY_KIND.lock as ManifestLock["version"],
    manifestFingerprint,
    entities: entityRecords,
    outputs: outputRecords,
  };

  const previousSemanticPayload =
    previousLock === null
      ? null
      : {
          version: previousLock.version,
          manifestFingerprint: previousLock.manifestFingerprint,
          entities: previousLock.entities,
          outputs: previousLock.outputs,
        };

  const nextLock =
    previousLock !== null && deepEqual(previousSemanticPayload, semanticLockPayload)
      ? previousLock
      : {
          ...semanticLockPayload,
          generatedAt: nowIso(),
        };

  const nextManagedIndex: ManagedIndex = {
    version: LATEST_VERSION_BY_KIND["managed-index"] as ManagedIndex["version"],
    managedSourcePaths: loaded.managedSourcePaths,
    managedOutputPaths: [...desiredByPath.keys()].sort((left, right) => left.localeCompare(right)),
  };

  return {
    operations: operations.sort(
      (left, right) =>
        Number(left.type === "delete") - Number(right.type === "delete") || left.path.localeCompare(right.path),
    ),
    diagnostics,
    nextLock,
    artifactsByPath: desiredByPath,
    nextManagedIndex,
  };
}

function resolvePriorRegistryProvenance(
  previous: ManifestLock["entities"][number] | undefined,
  registry: string,
): Pick<ManifestLock["entities"][number], "importedSourceSha256" | "registryRevision"> {
  if (!previous || previous.registry !== registry) {
    return {};
  }

  return {
    importedSourceSha256: previous.importedSourceSha256,
    registryRevision: previous.registryRevision,
  };
}

function parseCodedError(error: unknown): { code: string; message: string; entityId?: string } | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }

  const match = /^(?<code>[A-Z0-9_]+):\s*(?<message>.+)$/u.exec(error.message);
  if (!match || !match.groups) {
    return undefined;
  }

  const code = match.groups.code;
  const message = match.groups.message;
  if (!code || !message) {
    return undefined;
  }

  return {
    code,
    message,
  };
}
