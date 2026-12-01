# `packages/toolkit/src/skills-integration.ts`

## Purpose

Implements Harness-native integration with `skills.sh` for:

- `skill find` discovery parsing
- `skill import` sandboxed `skills add` execution
- audit extraction + strict allow/deny policy
- imported payload validation (paths, symlinks, text and binary payloads, size/count limits)

## Runtime model

- Uses a temporary sandbox directory for each invocation.
- Executes pinned `npx -y skills@1.4.6 ...`.
- For imports, reads copied payload from `.agents/skills/<upstream-skill>` inside the sandbox.
- Stages the complete skill before publication. Replacing a skill retains its manifest target, enablement and provider overrides. The prior directory, its local access permissions and the workspace metadata stay recoverable through provenance publication. Interrupted swaps leave a recovery copy under `.harness/.backup/skill-*`.
- Registry-authored sidecars seed new skills. Ordinary registry pulls preserve existing overrides. A pull with `--force` refreshes a registry file only when its provider still uses the default path. A relocated override stays local. If multiple providers point to the same file, a refresh of that file affects all of them.

## Safety gates

- Audit policy defaults:
  - Block unaudited imports unless `allowUnaudited` is true.
  - Allow warn-level audit results (e.g. `Low Risk`, `Med Risk`) with a warning diagnostic.
  - Block fail-level audit results (e.g. `High Risk`, `Critical`) unless `allowUnsafe` is true.
- Payload policy:
  - Validates upstream skill ids (no path separators or traversal segments)
  - Requires top-level `SKILL.md`
  - Rejects symlinks
  - Rejects invalid paths and root `OVERRIDES.<provider>.yaml` sidecars from third-party skill payloads
  - Text files are stored as UTF-8; binary files (e.g. fonts, images) are stored as base64
  - Enforces per-file and total payload size/count limits

## Key exports

- `SKILLS_CLI_VERSION`
- `findSkills(query, deps?)`
- `prepareSkillImport(input, deps?)`
- parser helpers:
  - `parseSkillsFindOutput(rawText)`
  - `parseSkillsImportReport(rawText, upstreamSkill)`
  - `classifyAuditOutcome(value)`
  - `evaluateSkillAudit(providers, options)`
