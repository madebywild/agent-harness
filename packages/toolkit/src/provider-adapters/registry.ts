import type { ProviderAdapter, ProviderId } from "../types.js";
import { buildAntigravityAdapter } from "./antigravity.js";
import { buildClaudeAdapter } from "./claude.js";
import { buildCodexAdapter } from "./codex.js";
import { buildCopilotAdapter } from "./copilot.js";
import { buildCursorAdapter } from "./cursor.js";
import type { SkillFileIndex } from "./types.js";

export function buildProviderAdapters(skillFilesByEntityId: SkillFileIndex): Record<ProviderId, ProviderAdapter> {
  return {
    antigravity: buildAntigravityAdapter(skillFilesByEntityId),
    codex: buildCodexAdapter(skillFilesByEntityId),
    claude: buildClaudeAdapter(skillFilesByEntityId),
    copilot: buildCopilotAdapter(skillFilesByEntityId),
    cursor: buildCursorAdapter(skillFilesByEntityId),
  };
}
