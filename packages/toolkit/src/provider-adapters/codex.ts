import path from "node:path";
import * as TOML from "@iarna/toml";
import type { ProviderAdapter, ProviderOverride, ProviderStateInput } from "../types.js";
import { deepMergeObjects, normalizeRelativePath, uniqSorted, withSingleTrailingNewline } from "../utils.js";
import { PROVIDER_DEFAULTS } from "./constants.js";
import { createProviderAdapter } from "./create-adapter.js";
import { renderCodexHookConfigObject } from "./hooks.js";
import { mergeMcpServers } from "./mcp.js";
import { codexAgentOptions } from "./subagents.js";
import type { ProviderDefinition, SkillFileIndex } from "./types.js";

const CODEX_DEFINITION: ProviderDefinition = {
  id: "codex",
  defaults: PROVIDER_DEFAULTS.codex,
  mcpRenderer: {
    format: "toml",
    render(servers) {
      return withSingleTrailingNewline(
        TOML.stringify({
          mcp_servers: servers as TOML.AnyJson,
        }),
      );
    },
  },
};

export function buildCodexAdapter(skillFilesByEntityId: SkillFileIndex): ProviderAdapter {
  const base = createProviderAdapter(CODEX_DEFINITION, skillFilesByEntityId);
  return {
    ...base,
    async renderSubagent(agent, override) {
      if (override?.enabled === false) return [];
      const config = {
        name: agent.name,
        description: agent.description,
        developer_instructions: agent.body,
        ...codexAgentOptions(override?.options ?? {}),
      };
      const target = codexAgentTarget(agent.id, override);
      if (target === PROVIDER_DEFAULTS.codex.mcpTarget)
        throw new Error(
          "Codex custom agents have individual TOML files. Remove the agent's targetPath override to use .codex/agents/<id>.toml.",
        );
      return [
        {
          path: target,
          ownerEntityId: agent.id,
          provider: "codex",
          format: "toml",
          content: withSingleTrailingNewline(TOML.stringify(config as TOML.JsonMap)),
        },
      ];
    },
    async renderProviderState(input) {
      validateCodexAgentNames(input);
      const enabledMcps = input.mcps.filter((entry) => input.mcpOverrideByEntity?.get(entry.id)?.enabled !== false);
      const enabledHooks = input.hooks.filter((entry) => input.hookOverrideByEntity?.get(entry.id)?.enabled !== false);
      const settingsPayload = input.settings?.payload;

      if (enabledMcps.length === 0 && enabledHooks.length === 0 && !settingsPayload) {
        return [];
      }

      const targetPath = resolveCodexConfigTargetPath(
        input,
        enabledMcps.map((entry) => entry.id),
        enabledHooks.map((entry) => entry.id),
      );
      let payload: Record<string, unknown> = {};

      if (enabledMcps.length > 0) {
        payload.mcp_servers = mergeMcpServers(enabledMcps, "codex") as unknown as TOML.AnyJson;
      }

      const codexHookConfig = renderCodexHookConfigObject(enabledHooks);
      if (codexHookConfig) {
        payload = deepMergeObjects(payload, codexHookConfig);
      }

      if (settingsPayload && "notify" in settingsPayload)
        throw new Error("CODEX_PROJECT_NOTIFY: configure notify in user settings or author a Stop hook");
      const mergedPayload = settingsPayload
        ? deepMergeObjects(payload, settingsPayload as Record<string, unknown>, true)
        : payload;

      if (Object.keys(mergedPayload).length === 0) {
        return [];
      }

      const ownerEntityId = uniqSorted([
        ...enabledMcps.map((entry) => entry.id),
        ...enabledHooks.map((entry) => entry.id),
        ...(input.settings ? [input.settings.id] : []),
      ]).join(",");

      return [
        {
          path: targetPath,
          content: withSingleTrailingNewline(TOML.stringify(mergedPayload as unknown as TOML.JsonMap)),
          ownerEntityId,
          provider: "codex",
          format: "toml",
        },
      ];
    },
  };
}

function codexAgentTarget(id: string, override?: ProviderOverride): string {
  return normalizeRelativePath(override?.targetPath ?? `.codex/agents/${id}.toml`);
}

// Codex discovers roles by the name inside the TOML file. Two distinct
// filenames with the same role name in one project silently shadow each other.
function validateCodexAgentNames(input: ProviderStateInput): void {
  const claimed = new Map<string, string>();
  for (const agent of input.subagents) {
    const override = input.subagentOverrideByEntity?.get(agent.id);
    if (override?.enabled === false) continue;
    const target = codexAgentTarget(agent.id, override);
    if (!/(?:^|\/)\.codex\/agents\/[^/]+\.toml$/u.test(target)) continue;
    const key = JSON.stringify([path.posix.dirname(target), agent.name]);
    const prior = claimed.get(key);
    if (prior) {
      throw new Error(
        `CODEX_AGENT_NAME_COLLISION: Codex agent files '${prior}' and '${target}' both declare '${agent.name}'. Give them distinct frontmatter names or disable one Codex projection.`,
      );
    }
    claimed.set(key, target);
  }
}

function resolveCodexConfigTargetPath(
  input: Parameters<NonNullable<ProviderAdapter["renderProviderState"]>>[0],
  enabledMcpIds: string[],
  enabledHookIds: string[],
): string {
  const targets = new Set<string>();

  for (const id of enabledMcpIds) {
    const targetPath = input.mcpOverrideByEntity?.get(id)?.targetPath;
    if (targetPath) {
      targets.add(normalizeRelativePath(targetPath));
    }
  }

  for (const hookId of enabledHookIds) {
    const targetPath = input.hookOverrideByEntity?.get(hookId)?.targetPath;
    if (targetPath) {
      targets.add(normalizeRelativePath(targetPath));
    }
  }

  if (targets.size > 1) {
    throw new Error(
      `CODEX_CONFIG_TARGET_CONFLICT: conflicting codex config targetPath overrides: ${[...targets].join(", ")}`,
    );
  }

  if (targets.size === 1) {
    return [...targets][0] as string;
  }

  return normalizeRelativePath(PROVIDER_DEFAULTS.codex.mcpTarget);
}
