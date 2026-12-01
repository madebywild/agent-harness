# Supported Providers

This document describes provider-native config locations and how `harness` maps canonical entities to those formats.

## Overview

`harness` keeps one canonical source of truth in `.harness/` and generates provider-native outputs into expected project paths.

Supported providers:

- OpenAI Codex (`codex`)
- Anthropic Claude Code (`claude`)
- GitHub Copilot (`copilot`)
- Cursor (`cursor`)
- Google Antigravity CLI (`antigravity`)

## Canonical entity coverage

| Entity | Codex | Claude | Copilot | Cursor | Antigravity |
| --- | --- | --- | --- | --- | --- |
| Prompt sections | Yes | Yes | Yes | — | Yes |
| Skills, MCP, subagents, command hooks | Yes | Yes | Yes | Yes | Yes |
| Project settings | Yes | Yes | Yes | — | Limited |
| Commands | — | Yes | Yes | — | — |

The "Prompt" output rows below are the single system-prompt artifact each provider generates. All
enabled `prompt_section` entities compose into it in manifest array order. Cursor emits
no prompt artifact.

Authoring examples: [Hook Authoring Guide](./hook-authoring.md)

## 1. OpenAI Codex

Codex reads repository skills from `.agents/skills/<id>/` and custom agents from `.codex/agents/<id>.toml`. Each agent file supplies `name`, `description`, and `developer_instructions`. Model options and supported feature or skill restrictions belong in its Codex override. Use the parent configuration for sandbox policy and MCP. The framework reports unsupported agent options during planning. [OpenAI custom agents](https://learn.chatgpt.com/docs/agent-configuration/subagents)

MCP servers, project settings and lifecycle hooks share `.codex/config.toml`. A project `turn_complete` notification produces a diagnostic. To run code at `Stop`, author a command that handles that event's input. When two entities define incompatible settings for the same field, planning reports `SETTINGS_CONFLICT`.

## 2. Anthropic Claude Code

### Native configuration locations

- Prompt: `CLAUDE.md`
- Skills: `.claude/skills/<skill-id>/`
- Subagents: `.claude/agents/<id>.md`
- MCP: `.mcp.json`
- Hooks/settings: `.claude/settings.json`

### Harness mapping

| Entity Type | Default Output Path | Format |
| --- | --- | --- |
| Prompt | `CLAUDE.md` | Markdown |
| Skills | `.claude/skills/<skill-id>/` | Markdown/JSON |
| MCP Config | `.mcp.json` (`mcpServers`) | JSON |
| Subagents | `.claude/agents/<id>.md` | Markdown |
| Hooks | `.claude/settings.json` (`hooks`) | JSON |

### Hook notes

- Uses Claude lifecycle event names (for example `PreToolUse`, `PostToolUse`, `SessionStart`).
- Supports canonical `command` hook handlers.
- Matcher support is event-dependent; invalid matcher usage fails in strict mode.

### Subagent notes

- Claude frontmatter always includes `name` and `description`.
- Overrides support tool and permission settings, `model`, `maxTurns`, `skills`, nested `mcpServers` and `hooks`, plus `memory`, `background`, `effort`, `isolation`, `color` and `initialPrompt`. Agents can also set `omitClaudeMd`, `autoCompactWindow`, or `experimental.cacheTtl`. [Anthropic frontmatter reference](https://code.claude.com/docs/en/sub-agents#frontmatter-reference)

## 3. GitHub Copilot

### Native configuration locations

- Prompt: `.github/copilot-instructions.md`
- Skills: `.github/skills/<skill-id>/`
- Subagents: `.github/agents/<id>.agent.md`
- MCP: `.vscode/mcp.json`
- Hooks: `.github/hooks/harness.generated.json`

### Harness mapping

| Entity Type | Default Output Path | Format |
| --- | --- | --- |
| Prompt | `.github/copilot-instructions.md` | Markdown |
| Skills | `.github/skills/<skill-id>/` | Markdown/JSON |
| MCP Config | `.vscode/mcp.json` (`servers`) | JSON |
| Subagents | `.github/agents/<id>.agent.md` | Markdown |
| Hooks | `.github/hooks/harness.generated.json` (`version: 1`) | JSON |

### Hook notes

- Uses Copilot CLI event names (for example `preToolUse`, `postToolUse`, `sessionStart`, `subagentStart`, `preCompact`).
- Supports canonical `command` handlers only.
- Matcher is unsupported for Copilot projection and fails in strict mode.

### Subagent notes

- Copilot frontmatter always includes `name` and `description`.
- Supported Copilot-specific override options: `model` (string or string array), `tools`, `handoffs`, `agents`, `mcp-servers`.

### Command notes

- Copilot prompt files include `agent`, `description`, and `argument-hint` when present in the canonical command source.
- Additional canonical command frontmatter is projected when present: `name`, `model`, `tools` (array of strings), and a non-default `agent`. `tools` may be authored as a single string in the source — the loader coerces it to a one-element array before rendering.

## 4. Cursor

### Native configuration locations

- Skills: `.cursor/skills/<skill-id>/`
- Subagents: `.cursor/agents/<id>.md`
- MCP: `.cursor/mcp.json`
- Hooks: `.cursor/hooks.json`

### Harness mapping

| Entity Type | Default Output Path | Format |
| --- | --- | --- |
| Skills | `.cursor/skills/<skill-id>/` | Markdown/JSON |
| MCP Config | `.cursor/mcp.json` (`mcpServers`) | JSON |
| Subagents | `.cursor/agents/<id>.md` | Markdown |
| Hooks | `.cursor/hooks.json` (`version: 1`) | JSON |

### Hook notes

- Uses Cursor lifecycle event names (for example `preToolUse`, `postToolUse`, `beforeSubmitPrompt`).
- Supports canonical `command` handlers only.
- Supports optional `matcher` and `timeout`.
- `cwd`/`env` command fields are unsupported and fail in strict mode.

### Subagent notes

- Frontmatter always includes `name` and `description`.
- Cursor-specific frontmatter fields: `model`, `readonly`, `is_background`.
- Value precedence: provider override `options` first, then canonical subagent frontmatter metadata.

## Google Antigravity CLI

Enable the provider with `harness provider enable antigravity`. Both Antigravity and Codex discover `AGENTS.md` and `.agents/skills/<id>/`. The lock records both providers when they generate identical native files from the same entities. Removing one provider retains the other provider's files. A divergent projection or colliding path override produces a diagnostic. Package targets work when the CLI starts in that package. [Customization discovery](https://antigravity.google/docs/customization-discovery)

Subagents render to `.agents/agents/<id>.md`. The default frontmatter enables delegation and sets `mainAgent: false`. Use the Antigravity override to set the tool allowlist, model tier, command execution policy or main-agent eligibility. [Google custom agents](https://antigravity.google/docs/subagents)

The MCP output is `.agents/mcp_config.json` with an `mcpServers` map. Local servers use `command`, remote Streamable HTTP servers use `serverUrl`. The adapter rejects SSE and unsupported environment interpolation. [Google MCP reference](https://antigravity.google/docs/mcp)

In `.agents/hooks.json`, each canonical hook ID names one group. Tool events contain matcher groups. SessionStart, Stop, PreInvocation and PostInvocation contain command arrays. Strict mode blocks unsupported projections. Best-effort mode reports each skipped capability. Project settings support `personal_customization_dir` in `.gemini/config.json`. [Google hooks reference](https://antigravity.google/docs/hooks)

## MCP server root key differences

| Provider | Root key |
| --- | --- |
| Codex | `mcp_servers` (TOML tables) |
| Claude | `mcpServers` |
| Antigravity | `mcpServers` |
| Copilot | `servers` |
| Cursor | `mcpServers` |

## Provider enablement

```bash
npx harness provider enable codex
npx harness provider enable claude
npx harness provider enable copilot
npx harness provider enable cursor
npx harness provider enable antigravity
```

Only enabled providers generate artifacts.

## Output path overrides

Each entity can override provider output path using sidecar override YAML:

```yaml
version: 1
targetPath: "custom/path/output.file"
```

Existing entities can use the conventional sidecar path for a newly enabled provider without editing the manifest. An explicit path in the manifest takes precedence. Hooks use this convention.

- `.harness/src/hooks/<id>.overrides.<provider>.yaml`

## Generated output formatting

Generated JSON is serialized by `stableStringify`
(`packages/toolkit/src/utils.ts`): keys sorted, two-space indent, trailing newline, and — because it
is `JSON.stringify` under the hood — one array element per line regardless of length.

**Generated files are owned by the generator, so formatters must not touch them.** A formatter with a
line-width heuristic (Biome collapses short arrays onto one line) will fight `apply` forever: `apply`
expands `"allow": [...]`, the formatter collapses it, and the file is permanently dirty. This affects
generated JSON artifacts and the `.harness/` workspace state alike (`manifest.lock.json`
`ownerEntityIds` arrays are the worst offender).

This repository resolves that by excluding harness-written JSON from Biome in `biome.json`, rather
than by teaching the renderer a formatter's heuristics — `stableStringify` output is a published
product consumed by projects that use no formatter at all, or a different one. The excluded globs are:

```
!.harness/*.json                          # manifest, lock, managed-index (not .harness/src/**, which is hand-authored)
!**/.claude/settings.json
!**/.mcp.json
!**/.vscode/mcp.json
!**/.cursor/mcp.json
!**/.cursor/hooks.json
!**/.github/hooks/harness.generated.json
```

They are `**/`-prefixed because a `target` on an entity relocates Claude artifacts into a package
subdirectory (see [Monorepo support](./monorepo.md)). Biome honors these exclusions even for paths
passed explicitly on the command line, so the Lefthook pre-commit hook respects them too.

Consuming projects that run a formatter over their repository should apply the same exclusions for
whichever artifacts they generate.

## References

- [OpenAI Codex Config Reference](https://developers.openai.com/codex/config-reference)
- [OpenAI Codex Hooks](https://developers.openai.com/codex/hooks)
- [OpenAI AGENTS.md Guide](https://developers.openai.com/codex/agents)
- [Claude Code Settings](https://docs.claude.com/en/docs/claude-code/settings)
- [Claude Code Hooks](https://code.claude.com/docs/en/hooks)
- [GitHub Copilot Hooks Configuration](https://docs.github.com/en/copilot/reference/hooks-configuration)
- [VS Code Copilot Hooks](https://code.visualstudio.com/docs/copilot/customization/hooks)
- [Cursor MCP](https://docs.cursor.com/context/model-context-protocol)
- [Cursor Skills](https://docs.cursor.com/agent/skills)
- [Cursor Subagents](https://docs.cursor.com/agent/subagents)
- [Cursor Hooks](https://docs.cursor.com/agent/hooks)
