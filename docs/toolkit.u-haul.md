# `packages/toolkit/src/u-haul.ts`

## Purpose

Implements `init --u-haul`, a legacy import flow that migrates provider-owned files into canonical `.harness/src/*` entities.

## Behavior

`u-haul` runs in two phases:

1. **Phase A (read-only planning)**
   - Detect legacy assets at default provider paths.
   - Parse and validate prompt sections, skills, MCP, subagents, hooks, settings, and commands.
   - Resolve provider precedence conflicts (`claude > codex > copilot > antigravity` by default; override via `--u-haul-precedence`).
   - Enable every detected provider, including one whose only artifact was resolved by precedence. Agents with the same ID use the selected body and keep each provider’s native options in its own override.
   - Plan deterministic id remaps for canonical id collisions (`-<type>`, then `-<n>`).
   - Build deletion list for imported legacy files.
   - Abort before mutation if any parse/validation error exists.

2. **Import and publication**
   - Render the candidate workspace in a temporary directory on the same filesystem.
   - Treat directories at optional native file paths as unrelated data. If a generated output needs that location, return an unmanaged collision diagnostic before moving original files.
   - Preserve every consumed file, including untracked files and binary skill assets, in `.harness/.backup/import/`. Unrecognized siblings stay in place.
   - Check native source fingerprints before retiring each file. A concurrent edit aborts the import.
   - Publish the generated outputs and prepared workspace. Rollback restores available originals exclusively. If another writer occupies a path, the diagnostic identifies the recovery directory. If the process is killed during publication, its `.harness-import-*` directory holds the staged files and recovery copies.

## Detection scope

- Prompt sections: `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md` (imported into a `system` prompt-section; summary counts use the `prompt-section` key)
- Skills: `.agents/skills/*`, `.codex/skills/*`, `.claude/skills/*`, `.github/skills/*`
- MCP: `.codex/config.toml` (`mcp_servers`), `.mcp.json` (`mcpServers`/`servers`), `.vscode/mcp.json` (`servers`)
- Subagents: `.codex/agents/*.toml`, `.agents/agents/*.md` and `.agents/agents/<name>/agent.md`, `.codex/config.toml` (`agents`), `.claude/agents/*.md`, `.github/agents/*.agent.md`
- Hooks: `.codex/config.toml` (`hooks` and `notify`), `.codex/hooks.json`, `.claude/settings.json` (`hooks`), `.github/hooks/harness.generated.json`
- Settings: provider settings payloads after removing sections consumed by imported entities
- Commands: `.claude/commands/*.md`, `.github/prompts/*.prompt.md`

Antigravity directory-format agents keep their native path through a provider override. Sibling resources stay in place. Duplicate native agent names stop the import. [Google agent discovery](https://antigravity.google/docs/subagents#custom-agents-markdown-format)

Google-specific instructions in `GEMINI.md` and `.agents/GEMINI.md` keep their native destinations and provider scope. The importer also reads Antigravity’s `.agents/mcp_config.json`, `.agents/hooks.json` and workspace `.gemini/config.json`. Markdown metadata uses YAML. Unsupported command fields, reserved override filenames and links inside a skill stop the import before publication. Shared paths alone select Codex by default. Use `--u-haul-precedence antigravity` to select Antigravity explicitly.

## Output summary

`init --u-haul` attaches `data.uHaul` to init output with:

- detected/imported counts by entity type
- precedence order
- auto-enabled providers
- deleted legacy paths
- precedence drops and collision remaps
- apply result summary (`operations`, `writtenArtifacts`, `prunedArtifacts`, `diagnostics`, `errorDiagnostics`)

When `errorDiagnostics > 0`, `init --u-haul` returns `ok: false` and non-zero exit code.
