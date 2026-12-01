# `packages/toolkit/src/provider-adapters/constants.ts`

## Purpose

Stores default generated output locations for each provider.

## Exports

- `PROVIDER_DEFAULTS`
- `getProviderDefaults(provider)`
- `providerEmitsArtifact(provider, artifact)` and `isNestable(provider, artifact)`

## Default targets

- `codex`
  - prompt: `AGENTS.md`
  - skills: `.agents/skills`
  - MCP: `.codex/config.toml`
  - hooks: `.codex/config.toml`
- `claude`
  - prompt: `CLAUDE.md`
  - skills: `.claude/skills`
  - MCP: `.mcp.json`
  - hooks: `.claude/settings.json`
- `copilot`
  - prompt: `.github/copilot-instructions.md`
  - skills: `.github/skills`
  - MCP: `.vscode/mcp.json`
  - hooks: `.github/hooks/harness.generated.json`
- `cursor`
  - prompt: `.cursor/prompt.md` (placeholder only; Cursor prompt projection is disabled in v1)
  - skills: `.cursor/skills`
  - MCP: `.cursor/mcp.json`
  - hooks: `.cursor/hooks.json`
- `antigravity`
  - prompt: `AGENTS.md`
  - skills: `.agents/skills`
  - MCP: `.agents/mcp_config.json`
  - hooks: `.agents/hooks.json`
