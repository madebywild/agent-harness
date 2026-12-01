# `packages/toolkit/src/provider-adapters/subagents.ts`

## Purpose

Shared helpers for subagent rendering across provider adapters.

## Exports

- Option parsers:
  - `codexAgentOptions`
  - `parseClaudeSubagentOptions`
  - `parseCopilotSubagentOptions`
  - `parseCursorSubagentOptions`
- Option types:
  - `CopilotSubagentOptions`
  - `CursorSubagentOptions`
- Renderer helper:
  - `renderSubagentMarkdown`

## Behavior

- Reads provider override `options` only when it is an object (arrays/non-objects are ignored).
- Projects provider options and validates restrictions before writing native files.
  - Codex supports model settings, feature restrictions, and skill restrictions. A skill rule must disable one name or one absolute path. Parent-only fields produce an error pointing to the agent override. [OpenAI agent schema](https://learn.chatgpt.com/docs/agent-configuration/subagents)
  - Claude merges supported native frontmatter with provider overrides, including structured MCP entries and hooks. Override aliases resolve before merging. [Claude subagent frontmatter](https://code.claude.com/docs/en/sub-agents#frontmatter-reference)
  - Copilot: `model?: string`, `tools?: string[]`, `handoffs?: string[]`
  - Cursor: `model?: string`, `readonly?: boolean`, `is_background?: boolean`
- Codex and Antigravity reject unsupported provider options.
- Renders canonical subagent content as markdown with frontmatter keys `name`, `description`, plus provider-specific extras.
- Serializes frontmatter values, including structured MCP entries via JSON-style encoding, trims subagent body
  whitespace, and enforces a single trailing newline.
