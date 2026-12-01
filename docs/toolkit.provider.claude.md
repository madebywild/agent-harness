# `packages/toolkit/src/provider-adapters/claude.ts`

## Purpose

Builds the Claude provider adapter.

## Export

- `buildClaudeAdapter(skillFilesByEntityId)`

## Provider behavior

- Defaults from `PROVIDER_DEFAULTS.claude`.
- MCP renderer: JSON via `createJsonMcpRenderer("mcpServers")`.
- MCP output uses top-level `mcpServers`.
- Remote server entries authored with `serverUrl` are rendered as `.mcp.json`'s `url` field (see
  [`normalizeMcpServerUrlField`](toolkit.provider.mcp.md)).
- Subagents:
  - renders `.claude/agents/<id>.md`
  - frontmatter includes `name`, `description` and supported agent metadata, including structured `hooks` and `mcpServers`
  - provider overrides take precedence over canonical frontmatter
- Hooks:
  - renders consolidated hook config to `.claude/settings.json` (or overridden target)
  - uses shared projection helper `renderClaudeHookSettings(...)`
