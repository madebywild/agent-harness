import path from "node:path";
import { toJSONSchema, z } from "zod";
import {
  assertLatestVersion,
  type DocumentKind,
  detectDocumentVersion,
  isLatestVersion,
  LATEST_SCHEMA_MAJOR,
  LATEST_VERSION_BY_KIND,
  type VersionDetectionResult,
  VersionError,
} from "./versioning.js";

export const PROVIDERS = ["codex", "claude", "copilot", "cursor", "antigravity"] as const;

export const providerIdSchema = z.enum(PROVIDERS);
export type ProviderId = z.infer<typeof providerIdSchema>;

export const entityTypes = [
  "prompt_section",
  "skill",
  "mcp_config",
  "subagent",
  "hook",
  "settings",
  "command",
] as const;
export const entityTypeSchema = z.enum(entityTypes);
export type EntityType = z.infer<typeof entityTypeSchema>;

export const DEFAULT_REGISTRY_ID = "local" as const;

export const registryIdSchema = z
  .string()
  .min(1)
  .regex(/^[a-zA-Z0-9._-]+$/);
export type RegistryId = z.infer<typeof registryIdSchema>;

const relativePathSchema = z
  .string()
  .min(1)
  .refine((value) => !value.startsWith("/"), "path must be relative")
  .refine((value) => !value.includes("\\"), "path must use POSIX separators")
  .refine((value) => !/^[a-zA-Z]:/u.test(value), "path must not be Windows drive-prefixed")
  .refine((value) => !value.split("/").includes(".."), "path must not traverse parent")
  .refine((value) => path.posix.normalize(value) !== ".", "path must not resolve to current directory");

export const localRegistryDefinitionSchema = z
  .object({
    type: z.literal("local"),
  })
  .strict();

export const gitRegistryDefinitionSchema = z
  .object({
    type: z.literal("git"),
    url: z.string().min(1),
    ref: z.string().min(1),
    rootPath: relativePathSchema.optional(),
    tokenEnvVar: z.string().min(1).optional(),
  })
  .strict();

export const registryDefinitionSchema = z.discriminatedUnion("type", [
  localRegistryDefinitionSchema,
  gitRegistryDefinitionSchema,
]);
export type RegistryDefinition = z.infer<typeof registryDefinitionSchema>;

const registriesSchema = z
  .object({
    default: registryIdSchema.default(DEFAULT_REGISTRY_ID),
    entries: z.record(registryIdSchema, registryDefinitionSchema).default({ [DEFAULT_REGISTRY_ID]: { type: "local" } }),
  })
  .strict();

const providerRelativePathMapSchema = z.partialRecord(providerIdSchema, relativePathSchema.optional());

export const providerOverrideV1Schema = z
  .object({
    version: z.literal(1),
    enabled: z.boolean().optional(),
    targetPath: relativePathSchema.optional(),
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const entityRefBaseSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .regex(/^[a-zA-Z0-9._-]+$/),
    type: entityTypeSchema,
    registry: registryIdSchema,
    sourcePath: relativePathSchema,
    // Monorepo support: relative directory the generated artifacts are placed under.
    // Only relocates output (never sourcePath); applied per (provider, artifact) capability.
    target: relativePathSchema.optional(),
    overrides: providerRelativePathMapSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const promptSectionEntityRefSchema = entityRefBaseSchema.extend({
  type: z.literal("prompt_section"),
});

export const skillEntityRefSchema = entityRefBaseSchema.extend({
  type: z.literal("skill"),
});

export const mcpEntityRefSchema = entityRefBaseSchema.extend({
  type: z.literal("mcp_config"),
});

export const subagentEntityRefSchema = entityRefBaseSchema.extend({
  type: z.literal("subagent"),
});

export const hookEntityRefSchema = entityRefBaseSchema.extend({
  type: z.literal("hook"),
});

export const settingsEntityRefSchema = entityRefBaseSchema.extend({
  type: z.literal("settings"),
});

export const commandEntityRefSchema = entityRefBaseSchema.extend({
  type: z.literal("command"),
});

export const entityRefSchema = z.discriminatedUnion("type", [
  promptSectionEntityRefSchema,
  skillEntityRefSchema,
  mcpEntityRefSchema,
  subagentEntityRefSchema,
  hookEntityRefSchema,
  settingsEntityRefSchema,
  commandEntityRefSchema,
]);

export const agentsManifestV1Schema = z
  .object({
    version: z.literal(1),
    providers: z
      .object({
        enabled: z.array(providerIdSchema).default([]),
      })
      .strict(),
    registries: registriesSchema,
    entities: z.array(entityRefSchema).default([]),
  })
  .strict();

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const providerShaMapSchema = z.partialRecord(providerIdSchema, sha256Schema.optional());

const registryRevisionSchema = z
  .object({
    kind: z.literal("git"),
    ref: z.string().min(1),
    commit: z.string().min(1),
  })
  .strict();
export type RegistryRevision = z.infer<typeof registryRevisionSchema>;

const lockEntitySchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9._-]+$/),
    type: entityTypeSchema,
    registry: registryIdSchema,
    sourceSha256: sha256Schema,
    overrideSha256ByProvider: providerShaMapSchema,
    importedSourceSha256: sha256Schema.optional(),
    registryRevision: registryRevisionSchema.optional(),
  })
  .strict();

export const manifestLockV1Schema = z
  .object({
    version: z.literal(1),
    generatedAt: z.string().datetime(),
    manifestFingerprint: sha256Schema,
    entities: z.array(lockEntitySchema.extend({ type: z.enum([...entityTypes, "prompt"]) })),
    outputs: z.array(
      z
        .object({
          path: relativePathSchema,
          provider: providerIdSchema,
          contentSha256: sha256Schema,
          ownerEntityIds: z.array(z.string().regex(/^[a-zA-Z0-9._-]+$/)),
        })
        .strict(),
    ),
  })
  .strict();

export const managedIndexV1Schema = z
  .object({
    version: z.literal(1),
    managedSourcePaths: z.array(relativePathSchema),
    managedOutputPaths: z.array(relativePathSchema),
  })
  .strict();

export const behaviorKeyNameSchema = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/u);

export const behaviorMapEntrySchema = z
  .object({
    description: z.string().optional(),
    default: z.string().min(1),
    values: z.record(z.string().min(1), z.string()),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (Object.keys(entry.values).length === 0) {
      ctx.addIssue({ code: "custom", message: "values must define at least one entry" });
    } else if (!(entry.default in entry.values)) {
      ctx.addIssue({ code: "custom", message: `default '${entry.default}' is not among the defined values` });
    }
  });

export const behaviorMapV1Schema = z
  .object({
    version: z.literal(1),
    keys: z.record(behaviorKeyNameSchema, behaviorMapEntrySchema),
  })
  .strict();

export const behaviorConfigSchema = z.record(behaviorKeyNameSchema, z.string().min(1));

export const registryManifestSchema = z
  .object({
    version: z.literal(1),
    title: z.string().min(1),
    description: z.string().min(1),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const presetRegistryTargetSchema = z
  .object({
    registry: registryIdSchema,
  })
  .strict();

const presetEntitySourceSchema = z
  .object({
    registry: registryIdSchema.optional(),
  })
  .strict();

const presetOperationBaseSchema = z
  .object({
    label: z.string().min(1).optional(),
  })
  .strict();

export const presetRegisterRegistryOperationSchema = presetOperationBaseSchema.extend({
  type: z.literal("register_registry"),
  registry: registryIdSchema,
  definition: registryDefinitionSchema,
});

export const presetEnableProviderOperationSchema = presetOperationBaseSchema.extend({
  type: z.literal("enable_provider"),
  provider: providerIdSchema,
});

const presetEntityIdSchema = z
  .string()
  .min(1)
  .regex(/^[a-zA-Z0-9._-]+$/);

export const presetAddPromptSectionOperationSchema = presetOperationBaseSchema.extend({
  type: z.literal("add_prompt_section"),
  id: presetEntityIdSchema,
  target: relativePathSchema.optional(),
  source: presetEntitySourceSchema.optional(),
});

export const presetAddSkillOperationSchema = presetOperationBaseSchema.extend({
  type: z.literal("add_skill"),
  id: presetEntityIdSchema,
  target: relativePathSchema.optional(),
  source: presetEntitySourceSchema.optional(),
});

export const presetAddMcpOperationSchema = presetOperationBaseSchema.extend({
  type: z.literal("add_mcp"),
  id: presetEntityIdSchema,
  target: relativePathSchema.optional(),
  source: presetEntitySourceSchema.optional(),
});

export const presetAddSubagentOperationSchema = presetOperationBaseSchema.extend({
  type: z.literal("add_subagent"),
  id: presetEntityIdSchema,
  target: relativePathSchema.optional(),
  source: presetEntitySourceSchema.optional(),
});

export const presetAddHookOperationSchema = presetOperationBaseSchema.extend({
  type: z.literal("add_hook"),
  id: presetEntityIdSchema,
  target: relativePathSchema.optional(),
  source: presetEntitySourceSchema.optional(),
});

// Settings are root-only in this version, so add_settings carries no target.
export const presetAddSettingsOperationSchema = presetOperationBaseSchema.extend({
  type: z.literal("add_settings"),
  provider: providerIdSchema,
  source: presetEntitySourceSchema.optional(),
});

export const presetAddCommandOperationSchema = presetOperationBaseSchema.extend({
  type: z.literal("add_command"),
  id: presetEntityIdSchema,
  target: relativePathSchema.optional(),
  source: presetEntitySourceSchema.optional(),
});

export const presetOperationSchema = z.discriminatedUnion("type", [
  presetRegisterRegistryOperationSchema,
  presetEnableProviderOperationSchema,
  presetAddPromptSectionOperationSchema,
  presetAddSkillOperationSchema,
  presetAddMcpOperationSchema,
  presetAddSubagentOperationSchema,
  presetAddHookOperationSchema,
  presetAddSettingsOperationSchema,
  presetAddCommandOperationSchema,
]);

export const presetDefinitionSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .regex(/^[a-zA-Z0-9._-]+$/),
    name: z.string().min(1),
    description: z.string().min(1),
    recommended: z.boolean().optional(),
    // Parent preset id to inherit add_skill / add_prompt_section operations from (registry presets
    // only). Resolved transitively with nearest-wins dedupe; validated for existence + acyclicity.
    extends: presetEntityIdSchema.optional(),
    registries: z.array(presetRegistryTargetSchema).optional(),
    operations: z.array(presetOperationSchema).min(1),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const agentsManifestSchema = agentsManifestV1Schema;
export const manifestLockV2Schema = manifestLockV1Schema.extend({
  version: z.literal(2),
  entities: z.array(lockEntitySchema),
  outputs: z.array(
    manifestLockV1Schema.shape.outputs.element.omit({ provider: true }).extend({
      providers: z.array(providerIdSchema).min(1),
    }),
  ),
});
export const manifestLockSchema = manifestLockV2Schema;
export const managedIndexSchema = managedIndexV1Schema;
export const providerOverrideSchema = providerOverrideV1Schema;
export const behaviorMapSchema = behaviorMapV1Schema;

export const schemas = {
  agentsManifestV1Schema,
  manifestLockV1Schema,
  manifestLockV2Schema,
  managedIndexV1Schema,
  providerOverrideV1Schema,
  behaviorMapV1Schema,
  behaviorMapSchema,
  behaviorMapEntrySchema,
  behaviorConfigSchema,
  registryManifestSchema,
  presetDefinitionSchema,
  presetOperationSchema,
  localRegistryDefinitionSchema,
  gitRegistryDefinitionSchema,
  registryDefinitionSchema,
  agentsManifestSchema,
  manifestLockSchema,
  managedIndexSchema,
  providerOverrideSchema,
  entityRefSchema,
  promptSectionEntityRefSchema,
  skillEntityRefSchema,
  mcpEntityRefSchema,
  subagentEntityRefSchema,
  hookEntityRefSchema,
  settingsEntityRefSchema,
  commandEntityRefSchema,
};

export type ProviderOverride = z.infer<typeof providerOverrideSchema>;
export type EntityRef = z.infer<typeof entityRefSchema>;
export type PromptSectionEntityRef = z.infer<typeof promptSectionEntityRefSchema>;
export type SkillEntityRef = z.infer<typeof skillEntityRefSchema>;
export type McpEntityRef = z.infer<typeof mcpEntityRefSchema>;
export type SubagentEntityRef = z.infer<typeof subagentEntityRefSchema>;
export type HookEntityRef = z.infer<typeof hookEntityRefSchema>;
export type SettingsEntityRef = z.infer<typeof settingsEntityRefSchema>;
export type CommandEntityRef = z.infer<typeof commandEntityRefSchema>;
export type BehaviorMap = z.infer<typeof behaviorMapV1Schema>;
export type BehaviorMapEntry = z.infer<typeof behaviorMapEntrySchema>;
export type BehaviorConfig = z.infer<typeof behaviorConfigSchema>;
export type AgentsManifest = z.infer<typeof agentsManifestV1Schema>;
export type ManifestLock = z.infer<typeof manifestLockSchema>;
export type ManagedIndex = z.infer<typeof managedIndexV1Schema>;
export type RegistryManifest = z.infer<typeof registryManifestSchema>;
export type PresetDefinition = z.infer<typeof presetDefinitionSchema>;
export type PresetOperation = z.infer<typeof presetOperationSchema>;

export function toJsonSchemas(): Record<string, object> {
  return {
    "agents-manifest.schema.json": toJSONSchema(agentsManifestSchema),
    "manifest-lock.schema.json": toJSONSchema(manifestLockSchema),
    "managed-index.schema.json": toJSONSchema(managedIndexSchema),
    "provider-override.schema.json": toJSONSchema(providerOverrideSchema),
    "behavior-map.schema.json": toJSONSchema(behaviorMapSchema),
    "behavior-config.schema.json": toJSONSchema(behaviorConfigSchema),
    "registry-manifest.schema.json": toJSONSchema(registryManifestSchema),
  };
}

export function parseManifest(input: unknown): AgentsManifest {
  return parseVersionedDocument("manifest", input, agentsManifestV1Schema);
}

export function parseManifestLock(input: unknown): ManifestLock {
  return parseVersionedDocument("lock", input, manifestLockSchema);
}

export function parseManagedIndex(input: unknown): ManagedIndex {
  return parseVersionedDocument("managed-index", input, managedIndexV1Schema);
}

export function parseProviderOverride(input: unknown): ProviderOverride {
  return parseVersionedDocument("provider-override", input, providerOverrideV1Schema);
}

export function parseBehaviorMap(input: unknown): BehaviorMap {
  return parseVersionedDocument("behavior-map", input, behaviorMapV1Schema);
}

export function parseBehaviorConfig(input: unknown): BehaviorConfig {
  return behaviorConfigSchema.parse(input);
}

export function parseRegistryManifest(input: unknown): RegistryManifest {
  return registryManifestSchema.parse(input);
}

export function parsePresetDefinition(input: unknown): PresetDefinition {
  return presetDefinitionSchema.parse(input);
}

function parseVersionedDocument<TSchema extends z.ZodTypeAny>(
  kind: DocumentKind,
  input: unknown,
  schema: TSchema,
): z.infer<TSchema> {
  assertLatestVersion(kind, input);
  return schema.parse(input);
}

export type { DocumentKind, VersionDetectionResult };
export { detectDocumentVersion, isLatestVersion, LATEST_SCHEMA_MAJOR, LATEST_VERSION_BY_KIND, VersionError };
