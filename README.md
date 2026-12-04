# Agent Harness

![Cover](public/cover.webp)

[![Node Version](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org/)
[![Package Manager](https://img.shields.io/badge/pnpm-10.2.0-blue)](https://pnpm.io/)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/madebywild/agent-harness)

Unified AI agent configuration management for Codex, Claude, Copilot, and Cursor. The Shadcn for agent harnesses.

Agent Harness is a TypeScript CLI tool and library that manages AI agent configurations (composable prompt sections, skills, MCP server configs, and subagents) from a single source of truth, generating provider-specific outputs for OpenAI Codex, Anthropic Claude Code, GitHub Copilot, and Cursor.

Like [shadcn/ui](https://ui.shadcn.com/) does for UI components, Agent Harness gives you full ownership of your agent configuration. Pull shared entities from external git registries into your project as full source code — not as opaque library imports. You can inspect, modify, and version every file. The CLI manages the plumbing; you own the content.

## How it works

Install Agent Harness in a project, then add a skill, prompt section, MCP config, subagent, or hook once under `.harness/src/`. Run `npx harness apply` and it renders that single source into the native config file each provider expects:

```
.harness/src/skills/my-skill/SKILL.md
                │
                ▼  npx harness apply
                │
    ┌───────────┼───────────┬───────────┐
    ▼           ▼           ▼           ▼
.codex/     .claude/    .github/    .cursor/
skills/     skills/     skills/     skills/
```

No copy-pasting a skill or prompt section into every provider's own format by hand, and no drift between them once you do. Edit the source once, run `apply`, and every enabled provider stays in sync.

On top of that, `npx harness registry` lets a team pull any of the above from a shared git repo, and `npx harness preset apply` bootstraps a whole set of them in one step.

## Features

### Unified agent config

- Single source of truth for all agent configurations in the `.harness/` directory
- Multi-provider support with simultaneous output generation for Codex, Claude, Copilot, and Cursor
- Monorepo co-location: place generated artifacts in per-package directories via a per-entity `target`, routed per provider capability
- Composable prompt sections that assemble into each provider's system prompt in manifest order, with per-section provider overrides (drop a section from one provider via `enabled: false`)
- Reusable skill management synchronized across providers
- Third-party skill discovery and import via [skills.sh](https://skills.sh) with audit gating
- Centralized MCP server configuration with merged outputs
- Subagent management with provider-specific rendering
- Lifecycle hook management (webhooks, scripts, notifications)
- Environment variable substitution via `{{PLACEHOLDER}}` syntax with `.env` file support
- Watch mode for automatic regeneration on file changes
- Strict file ownership with manifest-based integrity enforcement
- Explicit schema version management with `doctor` + `migrate`

### Shareable registries (the Shadcn model)

- Pull entities from external git registries directly into your project as full, editable source code
- No hidden abstractions — every pulled file lands in `.harness/src/` where you can inspect, modify, and commit it
- Per-entity registry provenance tracks where each entity originated
- Explicit `registry pull` workflow for refreshing imported entities on your terms
- Registries organize skills and prompt sections into category folders with optional `tags`; consumers add them by bare id (`add skill <id> --registry <name>`)
- Strict registry root: only `skills/`, `prompt-sections/`, and `presets/` may hold entities — every other entity type (MCP, subagents, hooks, settings, commands) ships inside a preset
- Preset-based workspace bootstrapping with bundled, local, and registry-backed presets, including registry preset inheritance via `extends`
- Teams can maintain a shared registry of battle-tested prompts, skills, hooks, and MCP configs that any project can adopt

## Quick Start

```bash
npm install --save-dev @madebywild/agent-harness-framework
npx harness init
```

Or start from a bundled preset:

```bash
npx harness init --preset starter
```

For first-run onboarding, you can ask harness to launch a specific agent CLI to author the shared prompt:

```bash
npx harness init --delegate claude
npx harness init --delegate codex
npx harness init --delegate copilot
```

This path auto-applies the bundled `delegate` preset, seeds `.harness/src/prompt-sections/system/SECTION.md` with one shared bootstrap prompt section for all providers, and then launches the selected agent CLI so it can inspect the repository and finish setup through non-interactive `pnpm harness` or `npx harness` commands.

### Migrating from existing provider configs (U-Haul)

Already have `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, or other provider-specific files? U-Haul imports them into canonical `.harness/src/` entities in one step:

```bash
npx harness init --u-haul
npx harness init --u-haul --u-haul-precedence codex  # override default precedence
```

U-Haul detects legacy assets across all three providers, resolves conflicts via provider precedence (default: `claude > codex > copilot`), materializes canonical entities, auto-enables contributing providers, removes imported legacy files, and runs `apply`. See [docs/toolkit.u-haul.md](docs/toolkit.u-haul.md) for the full behavior specification.

Then configure your workspace:

```bash
# Launch interactive TUI (default when TTY)
npx harness

# Enable providers
npx harness provider enable codex
npx harness provider enable claude
npx harness provider enable copilot

# Configure a git registry and set it as default
npx harness registry add corp --git-url git@github.com:acme/harness-registry.git --ref main
npx harness registry default set corp

# Add a prompt section (composes into the system prompt)
npx harness add prompt-section intro

# Add a skill
npx harness add skill my-skill

# Add a skill by bare id from a registry (category resolved automatically)
npx harness add skill commit-create --registry corp

# Find third-party skills via skills.sh
npx harness skill find "code review"

# Import a third-party skill
npx harness skill import owner/repo --skill my-skill

# Add MCP config
npx harness add mcp my-mcp

# Add subagent
npx harness add subagent researcher

# Add lifecycle hook
npx harness add hook my-hook

# List available presets
npx harness preset list

# Describe a preset
npx harness preset describe starter

# Apply a preset after init
npx harness preset apply starter

# Generate outputs
npx harness apply

# Watch for changes
npx harness watch
```

## Installation from source

For development of the library itself:

```bash
git clone <repo-url>
cd agent-harness
pnpm install
pnpm build
```

The CLI is available at `packages/toolkit/dist/cli.js`.

## CLI Commands

| Command                                                                 | Description                                                                                                   |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `npx harness init [--force] [--preset <id>] [--delegate <provider>]`    | Initialize `.harness/` structure, optionally apply a preset, and optionally launch delegated prompt authoring |
| `npx harness init --u-haul [--u-haul-precedence <provider>]`            | Import legacy provider configs into `.harness/`, resolve conflicts, and run apply                            |
| `npx harness`                                                           | Interactive TUI on TTY, `plan` on non-TTY/CI                                                                  |
| `npx harness --interactive`                                             | Force interactive mode                                                                                        |
| `npx harness --version`                                                 | Print CLI version                                                                                             |
| `npx harness doctor`                                                    | Report schema version health and migration blockers                                                           |
| `npx harness migrate [--dry-run]`                                        | Upgrade schema files to latest supported version                                                              |
| `npx harness provider enable <id>`                                      | Enable a provider (codex/claude/copilot/cursor)                                                               |
| `npx harness provider disable <id>`                                     | Disable a provider                                                                                            |
| `npx harness registry list`                                             | List configured registries                                                                                    |
| `npx harness registry add <name> --git-url <url> [--ref <branch>] [--root <path>] [--token-env <VAR>]` | Add a Git registry entry                                                                       |
| `npx harness registry remove <name>`                                    | Remove a configured registry                                                                                  |
| `npx harness registry default show/set <name>`                          | Show or set default registry                                                                                  |
| `npx harness registry pull [<type> <id>] [--registry <name>] [--force]` | Refresh imported entities                                                                                     |
| `npx harness registry validate [--path <path>]`                         | Validate a registry's structure                                                                               |
| `npx harness preset list [--registry <name>]`                           | List bundled, local, or registry presets                                                                      |
| `npx harness preset describe <id> [--registry <name>]`                  | Describe a preset                                                                                             |
| `npx harness preset apply <id> [--registry <name>]`                     | Materialize a preset into normal harness state                                                                |
| `npx harness add prompt-section <id> [--registry <name>] [--target <dir>]` | Add a prompt-section entity (composed into the system prompt in manifest order)                            |
| `npx harness skill find <query>`                                        | Search third-party skills via skills.sh                                                                       |
| `npx harness skill import <source> --skill <id> [--as <id>] [--replace]`| Import a third-party skill with audit gating                                                                  |
| `npx harness add skill <id> [--registry <name>] [--target <dir>]`       | Add a skill entity                                                                                            |
| `npx harness add mcp <id> [--registry <name>] [--target <dir>]`         | Add an MCP config entity                                                                                      |
| `npx harness add subagent <id> [--registry <name>] [--target <dir>]`    | Add a subagent entity                                                                                         |
| `npx harness add hook <id> [--registry <name>] [--target <dir>]`        | Add a lifecycle hook entity                                                                                   |
| `npx harness add command <id> [--registry <name>] [--target <dir>]`     | Add a command entity                                                                                          |
| `npx harness remove <type> <id> [--no-delete-source]`                   | Remove an entity (deletes source by default)                                                                  |
| `npx harness validate`                                                  | Validate manifest and files                                                                                   |
| `npx harness plan`                                                      | Preview changes (dry-run)                                                                                     |
| `npx harness apply`                                                     | Generate provider outputs                                                                                     |
| `npx harness watch [--debounceMs]`                                      | Watch mode with auto-apply                                                                                    |

Global flags:

- `--cwd <path>`: run against a specific workspace root.
- `--json`: emit a stable machine-readable envelope (`schemaVersion: "1"`).
- `--interactive`: force interactive mode when available.
- `--no-interactive`: force command mode.

## Schema Version Policy

- Normal runtime commands (`plan`, `apply`, `validate`, `watch`, `add/remove`, `provider enable/disable`) require current schema versions.
- If any schema is outdated, run:
  1. `npx harness doctor`
  2. `npx harness migrate`
  3. `npx harness apply`
- If a workspace schema is newer than the installed CLI, commands fail safely with `*_VERSION_NEWER_THAN_CLI`; upgrade the CLI before proceeding.
- `npx harness migrate` creates a backup snapshot under `.harness/.backup/<timestamp>/` and writes files atomically.
- The legacy single `prompt` entity was replaced by composable `prompt-section` entities. A workspace that still has a `type: "prompt"` entity fails with an actionable `PROMPT_ENTITY_REMOVED` error (move `prompts/<id>.md` to `prompt-sections/<id>/SECTION.md`, rename its override sidecars, and set the entity `type` to `prompt_section`). This source conversion is manual. Afterward, `harness migrate` also converts the former prompt kind in the historical lock and preserves output ownership.

## Project Structure

```
.harness/
├── manifest.json          # Entity + registry config
├── manifest.lock.json     # Generated state lock + registry provenance
├── managed-index.json     # Managed file index
├── .env                   # Per-workspace secrets (gitignored)
├── presets/               # Optional local preset packages
└── src/
    ├── prompt-sections/
    │   └── system/                      # A prompt section; sections compose in manifest order
    │       ├── SECTION.md
    │       ├── OVERRIDES.codex.yaml
    │       ├── OVERRIDES.claude.yaml
    │       ├── OVERRIDES.copilot.yaml
    │       └── OVERRIDES.cursor.yaml
    ├── skills/
    │   └── my-skill/
    │       ├── SKILL.md
    │       ├── OVERRIDES.codex.yaml
    │       ├── OVERRIDES.claude.yaml
    │       ├── OVERRIDES.copilot.yaml
    │       └── OVERRIDES.cursor.yaml
    ├── mcp/
    │   ├── my-mcp.json
    │   ├── my-mcp.overrides.codex.yaml
    │   ├── my-mcp.overrides.claude.yaml
    │   ├── my-mcp.overrides.copilot.yaml
    │   └── my-mcp.overrides.cursor.yaml
    ├── subagents/
    │   ├── researcher.md
    │   ├── researcher.overrides.codex.yaml
    │   ├── researcher.overrides.claude.yaml
    │   ├── researcher.overrides.copilot.yaml
    │   └── researcher.overrides.cursor.yaml
    ├── settings/
    │   └── claude.json
    ├── commands/
    │   └── fix-issue.md
    └── hooks/
        └── my-hook.json
.env.harness                   # Shared env parameters (optionally committed)
```

## Presets

Presets are bootstrap macros, not manifest entities.

- Bundled presets ship with the toolkit package.
- Local presets live under `.harness/presets/<id>/`.
- Registry presets live under `presets/<id>/` in a git registry, and may declare a top-level `extends: <parent-id>` to inherit another registry preset's `add_skill` / `add_prompt_section` operations (inherited ops apply parent-first, then the child's own — this is also the prompt-section composition order). `extends` is registry-only; a bundled or local preset that declares it is rejected.

The bundled `delegate` preset seeds one shared bootstrap prompt section for Claude, Codex, and Copilot. Delegated initialization also enables the explicitly selected provider. `init --delegate <provider>` uses that preset and then launches the selected agent CLI to replace the bootstrap content with the real project-specific prompt.

Applying a preset materializes normal harness state such as enabled providers, prompt-section/skill/subagent sources, settings, and commands. After that, the usual `validate`, `plan`, and `apply` workflow remains unchanged.

## Generated Outputs

| Entity | Codex | Claude | Copilot | Cursor | Antigravity |
| --- | --- | --- | --- | --- | --- |
| Instructions | `AGENTS.md` | `CLAUDE.md` | `.github/copilot-instructions.md` | — | `AGENTS.md` |
| Skills | `.agents/skills/` | `.claude/skills/` | `.github/skills/` | `.cursor/skills/` | `.agents/skills/` |
| MCP | `.codex/config.toml` | `.mcp.json` | `.vscode/mcp.json` | `.cursor/mcp.json` | `.agents/mcp_config.json` |
| Subagents | `.codex/agents/*.toml` | `.claude/agents/*.md` | `.github/agents/*.agent.md` | `.cursor/agents/*.md` | `.agents/agents/*.md` |
| Hooks | `.codex/config.toml` | `.claude/settings.json` | `.github/hooks/` | `.cursor/hooks.json` | `.agents/hooks.json` |

For an existing workspace, run `harness migrate --dry-run`, `harness migrate`, `harness plan`, then `harness apply`. Migration preserves the previous output hashes. Apply writes the new paths before removing owned files. If planning reports an edited old file or an unmanaged destination, preserve the edits in source or move the file aside and rerun. Codex inherits the sandbox from its parent session. For an existing per-agent `sandbox_mode`, configure the appropriate parent sandbox, or disable that agent’s Codex projection with `enabled: false` in its Codex override. Enable Antigravity explicitly with `harness provider enable antigravity`.

## Monorepo support

In a monorepo, co-locate generated artifacts with the package they describe using a per-entity `target`:

```bash
npx harness add prompt-section web --target packages/web
npx harness add skill api-testing --target packages/api
npx harness apply
# -> packages/web/CLAUDE.md and packages/api/.claude/skills/api-testing/SKILL.md
```

`target` relocates only the generated artifacts; canonical sources stay under `.harness/src/`. Routing is capability-aware: providers that discover an artifact when nested (Claude for all artifacts, Codex for prompts) place it in the package, while providers that do not (Copilot, Cursor) keep it at the repository root. Prompt sections group by target, so a root section plus per-package sections can coexist. See [docs/monorepo.md](docs/monorepo.md) for the full behavior.

## Monorepo Packages

### `@madebywild/agent-harness-manifest`

Zod schemas and TypeScript types for manifests, locks, and sidecars.

```typescript
import type {
  AgentsManifest,
  ProviderId,
  EntityRef,
} from "@madebywild/agent-harness-manifest";
```

### `@madebywild/agent-harness-framework`

The main toolkit with CLI and core engine.

```typescript
import { Planner, ProviderAdapter } from "@madebywild/agent-harness-framework";
```

## Development

```bash
# Install dependencies
pnpm install

# Build all packages
pnpm build

# Run type checks
pnpm typecheck

# Run tests
pnpm test

# Run containerized registry end-to-end tests
pnpm test:e2e:containers

# Lint and format
pnpm check:write

# Watch mode during development
pnpm --filter @madebywild/agent-harness-framework watch
```

## Release

This repository publishes three npm packages in lockstep:

- `@madebywild/agent-harness-manifest`
- `@madebywild/agent-harness-tui`
- `@madebywild/agent-harness-framework`

To release:

1. Bump `version` in `packages/manifest-schema/package.json`, `packages/tui/package.json`, and `packages/toolkit/package.json` to the same semver.
2. Merge the version bump PR.
3. Create and push a `vX.Y.Z` tag (e.g. `v1.12.0`). CI publishes the packages from the tag.

## Containerized E2E Tests

- `pnpm test` remains fast and does not require Docker.
- `pnpm test:e2e:containers` runs Docker-backed CLI end-to-end tests for remote git registries.
- A Docker-compatible container runtime is required for `pnpm test:e2e:containers`.
- The first run may be slower because it can pull the Gitea container image.

## Architecture

See [docs/architecture.md](docs/architecture.md) for detailed design documentation.

## Supported Providers

- **OpenAI Codex** - AGENTS.md and .codex/ configuration
- **Anthropic Claude Code** - CLAUDE.md and .claude/ configuration
- **GitHub Copilot** - .github/ copilot-instructions and skills
- **Google Antigravity CLI** - AGENTS.md and .agents/ customizations
- **Cursor** - .cursor/ skills, agents, MCP, and hooks

## License

MIT

## Project and release profile

CLI and packages for sharing agent configuration across Codex, Claude, Copilot, and Cursor.

- **Default branch** `main`.
- **Staging and previews** Local package verification follows the repository’s quality gates. A hosted staging application is not part of the documented npm release process.
- **Production and distribution** Pushing a `vX.Y.Z` tag runs the [npm publish workflow](.github/workflows/publish-npm.yml) for the [three packages](#release). The public entry point is [npm](https://www.npmjs.com/package/@madebywild/agent-harness-framework).
- **Release checks and recovery** Keep package versions in lockstep and use the checks and commands documented in this README.
- **Open release questions** Registry recovery procedure.
- **Engineering ownership** Engineering maintainer and backup are undocumented in this repository.
- **Local and CI checks** Declared local checks include `pnpm run check`, `pnpm run lint`, `pnpm run typecheck`. A checked-in validation workflow is undocumented.
