# `packages/toolkit/src/provider-adapters/codex.ts`

## Purpose

Builds the Codex provider adapter.

## Export

- `buildCodexAdapter(skillFilesByEntityId)`

## Provider behavior

Codex reads repository skills from `.agents/skills/<id>/` and custom agents from `.codex/agents/<id>.toml`. Each agent file supplies `name`, `description`, and `developer_instructions`. Codex discovers an agent by its declared name. Duplicate names in one project agent directory block apply. Model options and supported feature or skill restrictions belong in its Codex override. Use the parent configuration for sandbox policy and MCP. The framework reports unsupported agent options during planning. [OpenAI custom agents](https://learn.chatgpt.com/docs/agent-configuration/subagents)

MCP servers, project settings and lifecycle hooks share `.codex/config.toml`. A project `turn_complete` notification produces a diagnostic. To run code at `Stop`, author a command that handles that event's input. When two entities define incompatible settings for the same field, planning reports `SETTINGS_CONFLICT`.
