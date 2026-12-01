import type { ProviderAdapter } from "../types.js";
import { stableStringify } from "../utils.js";
import { PROVIDER_DEFAULTS } from "./constants.js";
import { createProviderAdapter } from "./create-adapter.js";
import { renderAntigravityHooks } from "./hooks.js";
import { groupByOutputPath, resolveOutputPath } from "./paths.js";
import { createJsonMcpRenderer } from "./renderers.js";
import { renderSubagentMarkdown } from "./subagents.js";
import type { SkillFileIndex } from "./types.js";

export function buildAntigravityAdapter(files: SkillFileIndex): ProviderAdapter {
  const id = "antigravity";
  const defaults = PROVIDER_DEFAULTS.antigravity;
  const base = createProviderAdapter({ id, defaults, mcpRenderer: createJsonMcpRenderer("mcpServers") }, files);
  return {
    ...base,
    async renderSubagent(agent, override) {
      if (override?.enabled === false) return [];
      const options = override?.options ?? {};
      const allowed = [
        "tools",
        "model",
        "mainAgent",
        "subagent",
        "commandExecutionPolicy",
        "mcpServers",
        "skills",
        "plugins",
      ];
      for (const key of Object.keys(options))
        if (!allowed.includes(key)) throw new Error("Unsupported Antigravity agent field: " + key);
      for (const [field, values] of Object.entries({
        model: ["inherit", "flash", "pro"],
        commandExecutionPolicy: ["off", "auto", "eager", "sandbox"],
      })) {
        const value = options[field];
        if (value !== undefined && (typeof value !== "string" || !values.includes(value)))
          throw new Error("Invalid Antigravity agent " + field);
      }
      for (const field of ["tools", "skills", "plugins"]) {
        const value = options[field];
        if (value !== undefined && (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")))
          throw new Error("Antigravity " + field + " must be a list of strings");
      }
      for (const field of ["mainAgent", "subagent"])
        if (options[field] !== undefined && typeof options[field] !== "boolean")
          throw new Error("Antigravity " + field + " must be boolean");
      if (
        options.mcpServers !== undefined &&
        (!Array.isArray(options.mcpServers) ||
          options.mcpServers.some((value) => !value || typeof value !== "object" || Array.isArray(value)))
      )
        throw new Error("Antigravity mcpServers must be a list of objects");
      const content = renderSubagentMarkdown(agent, { mainAgent: false, subagent: true, ...options });
      return [
        {
          path: resolveOutputPath({
            nestable: true,
            target: agent.target,
            targetPath: override?.targetPath,
            defaultRelative: ".agents/agents/" + agent.id + ".md",
          }),
          content,
          provider: id,
          format: "markdown",
          ownerEntityId: agent.id,
        },
      ];
    },
    async renderProviderState(input) {
      const artifacts = (await base.renderMcp?.(input.mcps, input.mcpOverrideByEntity)) ?? [];
      const enabled = input.hooks.filter((h) => input.hookOverrideByEntity?.get(h.id)?.enabled !== false);
      for (const [path, hooks] of groupByOutputPath(enabled, id, "hook", defaults.hookTarget, (key) =>
        input.hookOverrideByEntity?.get(key),
      )) {
        artifacts.push({
          path,
          content: renderAntigravityHooks(hooks),
          ownerEntityId: hooks.map((h) => h.id).join(","),
          format: "json",
          provider: id,
        });
      }
      if (input.settings) {
        const payload = input.settings.payload;
        if (
          Object.keys(payload).some((key) => key !== "personal_customization_dir") ||
          (payload.personal_customization_dir !== undefined && typeof payload.personal_customization_dir !== "string")
        )
          throw new Error("Antigravity workspace settings support personal_customization_dir only");
        artifacts.push({
          path: ".gemini/config.json",
          content: stableStringify(payload),
          ownerEntityId: input.settings.id,
          format: "json",
          provider: id,
        });
      }
      return artifacts;
    },
  };
}
