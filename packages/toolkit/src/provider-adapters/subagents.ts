import path from "node:path";
import type { CanonicalSubagent, ProviderOverride } from "../types.js";
import { withSingleTrailingNewline } from "../utils.js";

interface SubagentOptionsObject {
  [key: string]: unknown;
}

const claudeAliases = new Map([
  ["disallowed-tools", "disallowedTools"],
  ["permission-mode", "permissionMode"],
  ["mcp-servers", "mcpServers"],
  ["max-turns", "maxTurns"],
]);
const claudeFields = new Set([
  "model",
  "tools",
  "disallowedTools",
  "permissionMode",
  "mcpServers",
  "maxTurns",
  "skills",
  "hooks",
  "memory",
  "background",
  "effort",
  "isolation",
  "color",
  "initialPrompt",
  "omitClaudeMd",
  "autoCompactWindow",
  "experimental",
]);
export const claudeSubagentOptionKeys = new Set([...claudeFields, ...claudeAliases.keys()]);

export interface CopilotSubagentOptions {
  model?: string | string[];
  tools?: string[];
  handoffs?: string[];
  agents?: string[];
  mcpServers?: string[];
}

export interface CursorSubagentOptions {
  model?: string;
  readonly?: boolean;
  isBackground?: boolean;
}

export function codexAgentOptions(options: Record<string, unknown>) {
  const aliases: Record<string, string> = {
    reasoning: "model_reasoning_effort",
    modelReasoningEffort: "model_reasoning_effort",
  };
  const allowed = [
    "model",
    "model_reasoning_effort",
    "model_reasoning_summary",
    "model_verbosity",
    "features",
    "skills",
  ];
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    const field = aliases[key] ?? key;
    if (["skills.config", "skillsConfig", "skills-config"].includes(field)) {
      if (Object.hasOwn(output, "skills") || Object.hasOwn(options, "skills"))
        throw new Error("Conflicting Codex skill settings");
      output.skills = codexSkillRestrictions({ config: value });
      continue;
    }
    if (Object.hasOwn(output, field)) throw new Error("Duplicate Codex agent option: " + field);
    if (field.startsWith("model") && (typeof value !== "string" || !value.trim()))
      throw new Error("Codex agent field must be a non-empty string: " + field);
    if (["sandbox_mode", "approval_policy", "model_provider", "mcp_servers"].includes(field))
      throw new Error(
        `Codex custom agents inherit ${field} from the parent session. Apply the required policy in the parent and remove ${field} from the agent override, or set enabled: false on this Codex override to omit the agent.`,
      );
    if (!allowed.includes(field)) throw new Error("Unsupported Codex custom agent option: " + key);
    if (field === "model_reasoning_summary" && !["auto", "concise", "detailed", "none"].includes(value as string))
      throw new Error("Invalid Codex model_reasoning_summary");
    if (field === "model_verbosity" && !["low", "medium", "high"].includes(value as string))
      throw new Error("Invalid Codex model_verbosity");
    if (
      field === "features" &&
      (!asRecord(value) ||
        Object.entries(value as object).some(
          ([k, v]) =>
            !["shell_tool", "apps", "plugins", "memories", "request_permissions_tool"].includes(k) || v !== false,
        ))
    )
      throw new Error("Codex agent features may only disable supported capabilities");
    output[field] = field === "skills" ? codexSkillRestrictions(value) : value;
  }
  return output;
}

function codexSkillRestrictions(value: unknown): Record<string, unknown> {
  const skills = asRecord(value);
  if (!skills || Object.keys(skills).some((key) => !["config", "bundled", "include_instructions"].includes(key)))
    throw new Error("Codex agent skills support config, bundled.enabled and include_instructions");
  if ("bundled" in skills) {
    const bundled = asRecord(skills.bundled);
    if (!bundled || Object.keys(bundled).length !== 1 || bundled.enabled !== false)
      throw new Error("Codex agent skills.bundled may only set enabled = false");
  }
  if ("include_instructions" in skills && skills.include_instructions !== false)
    throw new Error("Codex agent skills.include_instructions may only be false");
  if ("config" in skills) {
    if (!Array.isArray(skills.config)) throw new Error("Codex agent skills.config must be an array");
    for (const raw of skills.config) {
      const row = asRecord(raw);
      const selector = row && (asString(row.name) || asString(row.path));
      if (
        !row ||
        row.enabled !== false ||
        !selector ||
        Object.keys(row).length !== 2 ||
        (row.path !== undefined && !path.posix.isAbsolute(selector) && !path.win32.isAbsolute(selector))
      )
        throw new Error("Each Codex agent skills.config entry must disable one skill by name or absolute path");
    }
  }
  return skills;
}

export function parseClaudeSubagentOptions(
  override: ProviderOverride | undefined,
  metadata: Record<string, unknown> = {},
) {
  const output = Object.fromEntries(Object.entries(metadata).filter(([key]) => claudeFields.has(key)));
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(override?.options ?? {})) {
    const field = claudeAliases.get(key) ?? key;
    if (!claudeFields.has(field)) continue;
    if (seen.has(field)) throw new Error("Duplicate Claude agent option: " + field);
    seen.add(field);
    output[field] = value;
  }
  for (const key of ["tools", "disallowedTools"]) {
    const value = output[key];
    if (key in output && !asString(value) && !(Array.isArray(value) && value.every(asString)))
      throw new Error("Claude " + key + " must be a tool list or a comma-separated string");
  }
  if (
    "permissionMode" in output &&
    !["default", "manual", "acceptEdits", "auto", "dontAsk", "bypassPermissions", "plan"].includes(
      output.permissionMode as string,
    )
  )
    throw new Error("Invalid Claude permissionMode");
  if (
    "mcpServers" in output &&
    !(Array.isArray(output.mcpServers) && output.mcpServers.every((value) => asString(value) || asRecord(value)))
  )
    throw new Error("Claude mcpServers must be a list of names or inline server definitions");
  return output;
}

export function parseCopilotSubagentOptions(override?: ProviderOverride): CopilotSubagentOptions {
  const options = readOptionsObject(override);
  return {
    model: asString(options.model) ?? asStringArray(options.model),
    tools: asStringArray(options.tools),
    handoffs: asStringArray(options.handoffs),
    agents: asStringArray(options.agents),
    mcpServers: asStringArray(readNamedOption(options, ["mcpServers", "mcp-servers"])),
  };
}

export function parseCursorSubagentOptions(override?: ProviderOverride): CursorSubagentOptions {
  const options = readOptionsObject(override);
  return {
    model: asString(options.model),
    readonly: asBoolean(options.readonly),
    isBackground: asBoolean(options.is_background),
  };
}

export function renderSubagentMarkdown(input: CanonicalSubagent, extraFrontmatter: Record<string, unknown>): string {
  const entries: Array<[string, unknown]> = [
    ["name", input.name],
    ["description", input.description],
  ];

  for (const [key, value] of Object.entries(extraFrontmatter)) {
    if (value !== undefined) {
      entries.push([key, value]);
    }
  }

  const frontmatterLines = entries.map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  const body = input.body.trim();
  return withSingleTrailingNewline(["---", ...frontmatterLines, "---", "", body].join("\n"));
}

function readOptionsObject(override?: ProviderOverride): SubagentOptionsObject {
  const candidate = override?.options;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return {};
  }
  return candidate;
}

function readNamedOption(options: SubagentOptionsObject, keys: string[]): unknown {
  for (const key of keys) {
    if (key in options) {
      return options[key];
    }
  }
  return undefined;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const output = value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  return output.length > 0 ? output : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
