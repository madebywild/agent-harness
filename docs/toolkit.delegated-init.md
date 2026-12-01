# `packages/toolkit/src/delegated-init.ts`

## Purpose

Implements the delegated prompt authoring flow: after `harness init --delegate <provider>`, launches the selected provider's CLI so it can inspect the repository and replace the bootstrap prompt with a project-specific one.

## Key exports

- `DELEGATED_INIT_PRESET_ID` — `"delegate"`, the bundled preset used by the delegation flow.
- `buildDelegatedBootstrapPrompt()` — returns the markdown content seeded into `.harness/src/prompt-sections/system/SECTION.md` by the `delegate` preset. Instructs the agent to use harness CLI commands, not edit generated files directly.
- `buildDelegatedInitTask()` — returns the task prompt passed to the provider CLI. Instructs it to replace the bootstrap content, add any other entities, and run `harness plan` + `apply`.
- `launchDelegatedInit(input, spawnImpl?)` — spawns the provider CLI with `stdio: "inherit"` and returns a promise that resolves on exit code 0 or rejects on failure.

## Provider CLI invocation

Delegated initialization runs the selected CLI in the project directory with the shared bootstrap task.

| Provider | Invocation |
| --- | --- |
| Claude Code | `claude -p --dangerously-skip-permissions <task>` |
| Codex | `codex exec --sandbox workspace-write <task>` |
| Copilot | `copilot -p <task>` |
| Cursor | `cursor-agent -p <task>` |
| Antigravity | `agy -p <task>` |

## Guard rails

`handleInit` validates before launching:

- `--delegate` + `--json` → `INIT_DELEGATE_JSON_UNSUPPORTED` (provider CLI takes over the terminal).
- `--delegate` on non-TTY or CI → `INIT_DELEGATE_REQUIRES_TTY`.
- `--delegate` + `--preset` (other than `delegate`) → `INIT_DELEGATE_PRESET_CONFLICT`.

## Testing

`launchDelegatedInit` accepts an optional `spawnImpl` parameter for testing without launching real processes.
