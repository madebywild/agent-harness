import type {
  AgentsManifest,
  DocumentKind,
  EntityRef,
  EntityType,
  ManagedIndex,
  ManifestLock,
  PresetDefinition,
  PresetOperation,
  ProviderId,
  ProviderOverride,
  RegistryDefinition,
  RegistryId,
  RegistryManifest,
} from "@madebywild/agent-harness-manifest";
import type { CanonicalHookEvent } from "./hooks.js";

export type {
  AgentsManifest,
  EntityRef,
  EntityType,
  ManagedIndex,
  ManifestLock,
  PresetDefinition,
  PresetOperation,
  ProviderId,
  ProviderOverride,
  RegistryDefinition,
  RegistryId,
  RegistryManifest,
};

export const CLI_ENTITY_TYPES = ["prompt-section", "skill", "mcp", "subagent", "hook", "settings", "command"] as const;
export type CliEntityType = (typeof CLI_ENTITY_TYPES)[number];

export const CLI_ENTITY_TO_MANIFEST_ENTITY: Record<CliEntityType, EntityType> = {
  "prompt-section": "prompt_section",
  skill: "skill",
  mcp: "mcp_config",
  subagent: "subagent",
  hook: "hook",
  settings: "settings",
  command: "command",
};

export function isCliEntityType(value: string): value is CliEntityType {
  return (CLI_ENTITY_TYPES as readonly string[]).includes(value);
}

export interface CanonicalPromptSection {
  id: string;
  body: string;
  /** Monorepo target directory the generated artifact is placed under (default: repo root). */
  target?: string;
}

export interface CanonicalSkill {
  id: string;
  files: Array<{ path: string; sha256: string }>;
  target?: string;
}

export interface CanonicalMcpConfig {
  id: string;
  json: Record<string, unknown>;
  target?: string;
}

export interface CanonicalSubagent {
  id: string;
  name: string;
  description: string;
  body: string;
  metadata: Record<string, unknown>;
  target?: string;
}

export type CanonicalHookMode = "strict" | "best_effort";

export type { CanonicalHookEvent } from "./hooks.js";

export interface CanonicalHookCommandHandler {
  type: "command";
  matcher?: string;
  command?: string;
  windows?: string;
  linux?: string;
  osx?: string;
  bash?: string;
  powershell?: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutSec?: number;
  timeout?: number;
  statusMessage?: string;
}

export interface CanonicalHookNotifyHandler {
  type: "notify";
  event?: "agent-turn-complete";
  command: string | string[];
}

export type CanonicalHookHandler = CanonicalHookCommandHandler | CanonicalHookNotifyHandler;

export interface CanonicalCommand {
  metadata?: Record<string, unknown>;
  id: string;
  description: string;
  argumentHint?: string;
  name?: string;
  model?: string;
  tools?: string[];
  agent?: string;
  body: string;
  target?: string;
}

export interface CanonicalSettings {
  id: ProviderId;
  provider: ProviderId;
  payload: Record<string, unknown>;
  sourceFormat: "json" | "toml";
}

export interface CanonicalHook {
  onUnsupported?: (capability: string) => void;
  id: string;
  mode: CanonicalHookMode;
  events: Partial<Record<CanonicalHookEvent, CanonicalHookHandler[]>>;
  target?: string;
}

export interface RenderedArtifact {
  mode?: number;
  path: string;
  content: string;
  encoding?: "base64";
  sharedNativePath?: boolean;
  ownerEntityId: string;
  provider: ProviderId;
  format: "markdown" | "json" | "toml";
}

export interface ProviderStateInput {
  mcps: CanonicalMcpConfig[];
  mcpOverrideByEntity?: Map<string, ProviderOverride | undefined>;
  subagents: CanonicalSubagent[];
  subagentOverrideByEntity?: Map<string, ProviderOverride | undefined>;
  hooks: CanonicalHook[];
  hookOverrideByEntity?: Map<string, ProviderOverride | undefined>;
  settings?: CanonicalSettings;
}

export interface ProviderAdapter {
  id: ProviderId;
  renderPromptSections?(
    sections: CanonicalPromptSection[],
    overrideByEntity?: Map<string, ProviderOverride | undefined>,
  ): Promise<RenderedArtifact[]>;
  renderSkill?(input: CanonicalSkill, override?: ProviderOverride): Promise<RenderedArtifact[]>;
  renderMcp?(
    input: CanonicalMcpConfig[],
    overrideByEntity?: Map<string, ProviderOverride | undefined>,
  ): Promise<RenderedArtifact[]>;
  renderSubagent?(input: CanonicalSubagent, override?: ProviderOverride): Promise<RenderedArtifact[]>;
  renderHooks?(
    input: CanonicalHook[],
    overrideByEntity?: Map<string, ProviderOverride | undefined>,
  ): Promise<RenderedArtifact[]>;
  renderCommand?(input: CanonicalCommand, override?: ProviderOverride): Promise<RenderedArtifact[]>;
  renderSettings?(input: CanonicalSettings): Promise<RenderedArtifact[]>;
  renderProviderState?(input: ProviderStateInput): Promise<RenderedArtifact[]>;
}

export type DiagnosticSeverity = "info" | "warning" | "error";

export interface Diagnostic {
  code: string;
  severity: DiagnosticSeverity;
  message: string;
  hint?: string;
  path?: string;
  entityId?: string;
  provider?: ProviderId;
}

export type VersionStatus = "current" | "outdated" | "unsupported" | "invalid" | "missing";

export interface VersionDiagnostic extends Diagnostic {
  kind: DocumentKind;
  status: VersionStatus;
  version?: number;
  latestVersion: number;
  canMigrate: boolean;
}

export interface DoctorResult {
  healthy: boolean;
  migrationNeeded: boolean;
  migrationPossible: boolean;
  files: VersionDiagnostic[];
  diagnostics: Diagnostic[];
}

export interface MigrationAction {
  kind: DocumentKind | "backup";
  path: string;
  action: "noop" | "migrate" | "rewrite" | "backup" | "skip";
  details: string;
}

export interface MigrationResult {
  success: boolean;
  dryRun: boolean;
  backupRoot?: string;
  actions: MigrationAction[];
  diagnostics: Diagnostic[];
}

export type OperationType = "create" | "update" | "delete" | "noop";

export interface Operation {
  expectedSha256?: string;
  type: OperationType;
  path: string;
  provider?: ProviderId;
  reason: string;
}

export interface PlanOptions {
  cwd?: string;
}

export interface ApplyOptions extends PlanOptions {
  json?: boolean;
}

export interface ValidationResult {
  valid: boolean;
  diagnostics: Diagnostic[];
}

export interface PlanResult {
  operations: Operation[];
  diagnostics: Diagnostic[];
  nextLock: ManifestLock;
}

export interface ApplyResult extends PlanResult {
  writtenArtifacts: string[];
  prunedArtifacts: string[];
}

export interface RemoveResult {
  entityType: CliEntityType;
  id: string;
}

export type LockEntityRecord = ManifestLock["entities"][number];
export type RegistryRevision = NonNullable<LockEntityRecord["registryRevision"]>;

export interface RegistryListEntry {
  id: RegistryId;
  definition: RegistryDefinition;
  isDefault: boolean;
}

export interface RegistryPullResult {
  updatedEntities: Array<{ type: CliEntityType; id: string }>;
}

export interface SkillDiscoveryResult {
  source: string;
  upstreamSkill: string;
  installs?: string;
  url?: string;
  rawLine: string;
}

export interface SkillsFindResult {
  query: string;
  results: SkillDiscoveryResult[];
  rawText: string;
  diagnostics: Diagnostic[];
}

export type SkillAuditOutcome = "pass" | "warn" | "fail" | "unknown";

export interface SkillAuditProviderResult {
  provider: "gen" | "socket" | "snyk";
  raw: string;
  outcome: SkillAuditOutcome;
}

export interface SkillAuditDecision {
  audited: boolean;
  allowed: boolean;
  reason: "pass" | "warn" | "fail" | "unaudited" | "not_evaluated";
  allowUnsafe: boolean;
  allowUnaudited: boolean;
  detailsUrl?: string;
  providers: SkillAuditProviderResult[];
}

export interface SkillImportProvenance {
  source: string;
  resolvedSource?: string;
  upstreamSkill: string;
  skillsCliVersion: string;
}

export interface SkillImportResult {
  importedId: string;
  requestedId: string;
  replaced: boolean;
  provenance: SkillImportProvenance;
  metadataPath?: string;
  fileCount: number;
  audit: SkillAuditDecision;
  diagnostics: Diagnostic[];
}

export interface RegistryValidationOptions {
  repoPath?: string;
  rootPath?: string;
}

export interface RegistryValidationResult {
  valid: boolean;
  diagnostics: Diagnostic[];
}

export type PresetSourceKind = "builtin" | "local" | "registry";

export interface PresetSummary {
  id: string;
  name: string;
  description: string;
  recommended: boolean;
  source: PresetSourceKind;
  registry?: RegistryId;
}

export interface ResolvedPresetSource {
  registry?: RegistryId;
  promptSections?: Record<string, string>;
  skills?: Record<string, Array<{ path: string; content: string }>>;
  mcp?: Record<string, Record<string, unknown>>;
  subagents?: Record<string, string>;
  hooks?: Record<string, Record<string, unknown>>;
  settings?: Partial<Record<ProviderId, Record<string, unknown>>>;
  commands?: Record<string, string>;
}

export interface ResolvedPreset {
  definition: PresetDefinition;
  source: PresetSourceKind;
  registry?: RegistryId;
  content: ResolvedPresetSource;
}

export interface PresetOperationResult {
  type: PresetOperation["type"];
  target: string;
  outcome: "applied" | "skipped";
  message: string;
}

export interface PresetApplyResult {
  preset: PresetSummary;
  results: PresetOperationResult[];
}

export interface LoadedPromptSection {
  entity: EntityRef;
  canonical: CanonicalPromptSection;
  sourceSha256: string;
  overrideByProvider: Map<ProviderId, ProviderOverride | undefined>;
  overrideShaByProvider: Partial<Record<ProviderId, string>>;
}

export interface LoadedSkillFile {
  mode?: number;
  encoding?: "base64";
  path: string;
  sha256: string;
  content: string;
}

export interface LoadedSkill {
  entity: EntityRef;
  canonical: CanonicalSkill;
  filesWithContent: LoadedSkillFile[];
  sourceSha256: string;
  overrideByProvider: Map<ProviderId, ProviderOverride | undefined>;
  overrideShaByProvider: Partial<Record<ProviderId, string>>;
}

export interface LoadedMcp {
  entity: EntityRef;
  canonical: CanonicalMcpConfig;
  sourceSha256: string;
  overrideByProvider: Map<ProviderId, ProviderOverride | undefined>;
  overrideShaByProvider: Partial<Record<ProviderId, string>>;
}

export interface LoadedSubagent {
  entity: EntityRef;
  canonical: CanonicalSubagent;
  sourceSha256: string;
  overrideByProvider: Map<ProviderId, ProviderOverride | undefined>;
  overrideShaByProvider: Partial<Record<ProviderId, string>>;
}

export interface LoadedHook {
  entity: EntityRef;
  canonical: CanonicalHook;
  sourceSha256: string;
  overrideByProvider: Map<ProviderId, ProviderOverride | undefined>;
  overrideShaByProvider: Partial<Record<ProviderId, string>>;
}

export interface LoadedCommand {
  entity: EntityRef;
  canonical: CanonicalCommand;
  sourceSha256: string;
  overrideByProvider: Map<ProviderId, ProviderOverride | undefined>;
  overrideShaByProvider: Partial<Record<ProviderId, string>>;
}

export interface LoadedSettings {
  entity: EntityRef;
  canonical: CanonicalSettings;
  sourceSha256: string;
}

export interface InternalPlanResult extends PlanResult {
  artifactsByPath: Map<string, { content: Buffer; mode?: number; provider: ProviderId; ownerEntityIds: string[] }>;
  nextManagedIndex: ManagedIndex;
}

export interface LoadResult {
  managedSourcePaths: string[];
  manifest: AgentsManifest;
  diagnostics: Diagnostic[];
  promptSections: LoadedPromptSection[];
  skills: LoadedSkill[];
  mcps: LoadedMcp[];
  subagents: LoadedSubagent[];
  hooks: LoadedHook[];
  settings: LoadedSettings[];
  commands: LoadedCommand[];
}
