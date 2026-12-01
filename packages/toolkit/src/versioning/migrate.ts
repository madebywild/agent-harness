import fs from "node:fs/promises";
import path from "node:path";
import {
  type AgentsManifest,
  type DocumentKind,
  detectDocumentVersion,
  LATEST_VERSION_BY_KIND,
  parseBehaviorMap,
  parseManagedIndex,
  parseManifest,
  parseManifestLock,
  parseProviderOverride,
} from "@madebywild/agent-harness-manifest";

import type { HarnessPaths } from "../paths.js";
import { copyWorkspaceFileToBackup, emptyManagedIndex } from "../repository.js";
import type {
  Diagnostic,
  ManagedIndex,
  ManifestLock,
  MigrationAction,
  MigrationResult,
  ProviderId,
  VersionDiagnostic,
} from "../types.js";
import {
  deepEqual,
  readOutput,
  sha256,
  stableStringify,
  withSingleTrailingNewline,
  workspacePathStat,
  writeFileAtomic,
} from "../utils.js";
import { runDoctor } from "./doctor.js";
import { defaultMigrationRegistry, resolveMigrationChain, runMigrationChain } from "./registry.js";

interface MigrateWorkspaceOptions {
  to?: "latest";
  dryRun?: boolean;
}

interface PendingWrite {
  kind: DocumentKind;
  path: string;
  content: string;
  details: string;
  action: MigrationAction["action"];
}

export async function runMigration(
  paths: HarnessPaths,
  options: MigrateWorkspaceOptions = {},
): Promise<MigrationResult> {
  if (options.to && options.to !== "latest") {
    return {
      success: false,
      dryRun: options.dryRun === true,
      actions: [],
      diagnostics: [
        {
          code: "MIGRATION_TARGET_UNSUPPORTED",
          severity: "error",
          message: `Unsupported migration target '${options.to}'. Only 'latest' is supported.`,
          path: ".harness",
        },
      ],
    };
  }

  const dryRun = options.dryRun === true;
  const doctor = await runDoctor(paths);
  const actions: MigrationAction[] = [];

  const unsupported = doctor.files.filter((file) => file.status === "unsupported");
  if (unsupported.length > 0) {
    return {
      success: false,
      dryRun,
      actions,
      diagnostics: [
        {
          code: "MIGRATION_DOWNGRADE_UNSUPPORTED",
          severity: "error",
          message: "Cannot migrate because one or more files use a newer schema than this CLI supports.",
          path: ".harness",
          hint: "Install a newer harness CLI and rerun 'harness doctor'.",
        },
        ...doctor.diagnostics,
      ],
    };
  }

  const invalid = doctor.files.filter((file) => file.status === "invalid" || file.status === "missing");
  if (invalid.length > 0) {
    return {
      success: false,
      dryRun,
      actions,
      diagnostics: [
        {
          code: "MIGRATION_BLOCKED_INVALID",
          severity: "error",
          message: "Migration is blocked by invalid or missing version metadata.",
          path: ".harness",
          hint: "Fix diagnostics from 'harness doctor' and rerun migration.",
        },
        ...doctor.diagnostics,
      ],
    };
  }

  const outdated = doctor.files.filter((file) => file.status === "outdated");
  if (outdated.length === 0) {
    actions.push({
      kind: "backup",
      path: ".harness",
      action: "noop",
      details: "Workspace is already on latest schema version",
    });
    return {
      success: true,
      dryRun,
      actions,
      diagnostics: [],
    };
  }

  const manifestText = (await readOutput(paths.root, ".harness/manifest.json"))?.toString("utf8");
  if (manifestText === undefined) {
    return {
      success: false,
      dryRun,
      actions,
      diagnostics: [
        {
          code: "MANIFEST_NOT_FOUND",
          severity: "error",
          message: "Missing manifest file at .harness/manifest.json",
          path: ".harness/manifest.json",
          hint: "Run 'harness init' first.",
        },
      ],
    };
  }

  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(manifestText) as unknown;
  } catch (error) {
    return {
      success: false,
      dryRun,
      actions,
      diagnostics: [
        {
          code: "MANIFEST_INVALID",
          severity: "error",
          message: error instanceof Error ? error.message : "Manifest must be valid JSON",
          path: ".harness/manifest.json",
        },
      ],
    };
  }

  let migratedManifest: AgentsManifest;
  try {
    migratedManifest = (await migrateVersionedObject("manifest", parsedManifest)) as AgentsManifest;
  } catch (error) {
    return {
      success: false,
      dryRun,
      actions,
      diagnostics: [toMigrationErrorDiagnostic(error, ".harness/manifest.json", "MANIFEST_MIGRATION_FAILED")],
    };
  }

  const pendingWrites: PendingWrite[] = [];

  for (const file of outdated) {
    if (file.kind !== "provider-override" && file.kind !== "behavior-map") continue;
    const yaml = await buildYamlWrite(paths, file);
    if (yaml.diagnostic) return { success: false, dryRun, actions, diagnostics: [yaml.diagnostic] };
    if (yaml.write) pendingWrites.push(yaml.write);
  }

  let lock: ManifestLock;
  let index: ManagedIndex;
  try {
    const priorLock = await readOutput(paths.root, ".harness/manifest.lock.json");
    lock =
      priorLock === null
        ? {
            version: LATEST_VERSION_BY_KIND.lock as ManifestLock["version"],
            generatedAt: new Date().toISOString(),
            manifestFingerprint: sha256(JSON.stringify(migratedManifest)),
            entities: [],
            outputs: [],
          }
        : parseManifestLock(await migrateVersionedObject("lock", JSON.parse(priorLock.toString("utf8"))));
    const priorIndex = await readOutput(paths.root, ".harness/managed-index.json");
    index =
      priorIndex === null
        ? emptyManagedIndex()
        : parseManagedIndex(await migrateVersionedObject("managed-index", JSON.parse(priorIndex.toString("utf8"))));
    index.managedOutputPaths = [...new Set(lock.outputs.map((output) => output.path))].sort();
  } catch (error) {
    return {
      success: false,
      dryRun,
      actions,
      diagnostics: [toMigrationErrorDiagnostic(error, ".harness", "MIGRATION_STATE_INVALID")],
    };
  }

  const manifestContent = stableStringify(migratedManifest);
  const lockContent = stableStringify(lock);
  const managedIndexContent = stableStringify(index);

  if (outdated.some((file) => file.kind === "manifest")) {
    const manifestWrite = await maybeWrite(
      paths.root,
      "manifest",
      ".harness/manifest.json",
      manifestContent,
      "Manifest schema migrated",
    );
    if (manifestWrite) pendingWrites.push(manifestWrite);
  }

  const lockWrite = await maybeWrite(
    paths.root,
    "lock",
    ".harness/manifest.lock.json",
    lockContent,
    "Migrated last-applied output ownership",
  );
  if (lockWrite) {
    pendingWrites.push(lockWrite);
  }

  const managedIndexWrite = await maybeWrite(
    paths.root,
    "managed-index",
    ".harness/managed-index.json",
    managedIndexContent,
    "Restored managed output paths from the applied lock",
  );
  if (managedIndexWrite) {
    pendingWrites.push(managedIndexWrite);
  }

  for (const write of pendingWrites) {
    actions.push({
      kind: write.kind,
      path: write.path,
      action: write.action,
      details: write.details,
    });
  }

  if (pendingWrites.length === 0) {
    return {
      success: true,
      dryRun,
      actions: [
        {
          kind: "backup",
          path: ".harness",
          action: "noop",
          details: "No file content changes required",
        },
      ],
      diagnostics: [],
    };
  }

  const backupRoot = path.join(paths.agentsDir, ".backup", migrationTimestamp());
  const backupTargets: string[] = [];
  for (const write of pendingWrites) {
    if (await workspacePathStat(paths.root, write.path)) {
      backupTargets.push(write.path);
    }
  }

  for (const target of backupTargets) {
    actions.push({
      kind: "backup",
      path: target,
      action: "backup",
      details: `Snapshot to ${path.posix.join(".harness/.backup", path.basename(backupRoot), target)}`,
    });
  }

  if (dryRun) {
    return {
      success: true,
      dryRun,
      backupRoot,
      actions,
      diagnostics: [],
    };
  }

  if (backupTargets.length) {
    await workspacePathStat(paths.root, ".harness/.backup");
    await fs.mkdir(path.dirname(backupRoot), { recursive: true });
    await fs.mkdir(backupRoot, { mode: 0o700 });
    await fs.writeFile(path.join(backupRoot, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 });
  }
  for (const target of backupTargets) {
    await copyWorkspaceFileToBackup(paths, target, backupRoot);
  }

  const writeOrder = sortWriteOrder(pendingWrites, new Set(outdated.map((file) => file.path)));
  for (const write of writeOrder) {
    await writeFileAtomic(path.join(paths.root, write.path), write.content);
  }

  return {
    success: true,
    dryRun,
    backupRoot,
    actions,
    diagnostics: [],
  };
}

async function buildYamlWrite(
  paths: HarnessPaths,
  file: VersionDiagnostic,
): Promise<{ write?: PendingWrite; diagnostic?: Diagnostic }> {
  try {
    if (!file.path) throw new Error("Missing YAML document path");
    const text = await readOutput(paths.root, file.path);
    if (!text) throw new Error(`Missing ${file.kind} file '${file.path}'`);
    const YAML = await import("yaml");
    const document = YAML.parseDocument(text.toString("utf8"));
    if (document.errors.length) throw document.errors[0];
    const migrated = await migrateVersionedObject(file.kind, document.toJS());
    // Retain comments and scalar styles when only the schema version changes.
    document.set("version", LATEST_VERSION_BY_KIND[file.kind]);
    const serialized = deepEqual(document.toJS(), migrated) ? document.toString() : YAML.stringify(migrated);
    const write = await maybeWrite(
      paths.root,
      file.kind,
      file.path,
      withSingleTrailingNewline(serialized),
      `${file.kind} schema migrated`,
    );
    return { write: write ?? undefined };
  } catch (error) {
    const code = file.kind === "behavior-map" ? "BEHAVIOR_MAP_MIGRATION_FAILED" : "OVERRIDE_MIGRATION_FAILED";
    return { diagnostic: toMigrationErrorDiagnostic(error, file.path, code, file.provider) };
  }
}

async function migrateVersionedObject(kind: DocumentKind, input: unknown): Promise<unknown> {
  const detected = detectDocumentVersion(kind, input);

  if (detected.status !== "ok") {
    throw new Error(`Cannot migrate ${kind}: missing or invalid version field`);
  }

  if (detected.version === undefined) {
    throw new Error(`Cannot migrate ${kind}: missing version value`);
  }

  const targetVersion = LATEST_VERSION_BY_KIND[kind];
  if (detected.version > targetVersion) {
    throw new Error(`Cannot migrate ${kind} from newer version ${detected.version}`);
  }

  if (detected.version === targetVersion) {
    return parseAsCurrent(kind, input);
  }

  const chain = resolveMigrationChain(defaultMigrationRegistry, kind, detected.version, targetVersion);

  if (chain === null) {
    // No migration chain available — fall back to bumping version and re-parsing.
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error(`Cannot migrate ${kind}: expected object document`);
    }

    const bumped = {
      ...(input as Record<string, unknown>),
      version: targetVersion,
    };
    return parseAsCurrent(kind, bumped);
  }

  const migrated = await runMigrationChain(defaultMigrationRegistry, kind, detected.version, targetVersion, input);
  return parseAsCurrent(kind, migrated.output);
}

function parseAsCurrent(kind: DocumentKind, input: unknown): unknown {
  switch (kind) {
    case "manifest":
      return parseManifest(input);
    case "provider-override":
      return parseProviderOverride(input);
    case "behavior-map":
      return parseBehaviorMap(input);
    case "lock":
      return input;
    case "managed-index":
      return input;
  }
}

async function maybeWrite(
  rootAbs: string,
  kind: DocumentKind,
  relativePath: string,
  content: string,
  details: string,
): Promise<PendingWrite | null> {
  const existing = (await readOutput(rootAbs, relativePath))?.toString("utf8");
  if (existing === content) {
    return null;
  }

  return {
    kind,
    path: relativePath,
    content,
    details,
    action: kind === "provider-override" || kind === "behavior-map" ? "migrate" : "rewrite",
  };
}

function sortWriteOrder(writes: PendingWrite[], outdated: ReadonlySet<string | undefined>): PendingWrite[] {
  const order: Record<DocumentKind, number> = {
    "provider-override": 0,
    "behavior-map": 1,
    "managed-index": 2,
    lock: 3,
    manifest: 4,
  };

  return [...writes].sort((left, right) => {
    // Finish repairs to current-version state before the last outdated document can become current.
    const byVersion = Number(outdated.has(left.path)) - Number(outdated.has(right.path));
    if (byVersion !== 0) return byVersion;
    const byKind = order[left.kind] - order[right.kind];
    if (byKind !== 0) {
      return byKind;
    }

    return left.path.localeCompare(right.path);
  });
}

function toMigrationErrorDiagnostic(
  error: unknown,
  pathValue: string | undefined,
  code: string,
  provider?: ProviderId,
): Diagnostic {
  return {
    code,
    severity: "error",
    message: error instanceof Error ? error.message : "Migration failed",
    path: pathValue,
    provider,
  };
}

function migrationTimestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}
