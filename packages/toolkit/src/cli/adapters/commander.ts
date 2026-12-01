import { createRequire } from "node:module";
import { providerIdSchema } from "@madebywild/agent-harness-manifest";
import { Command, CommanderError } from "commander";
import { CLI_ENTITY_TYPES } from "../../types.js";
import { U_HAUL_DEFAULT_PRECEDENCE } from "../../u-haul.js";
import type { CliResolvedContext, CommandInput, CommandOutput } from "../contracts.js";
import { ensureInteractiveFeasible } from "../utils/runtime.js";

const require = createRequire(import.meta.url);
const packageJson = require("../../../package.json") as { version?: string };

interface CommanderAdapterApi {
  execute: (input: CommandInput, context: CliResolvedContext) => Promise<CommandOutput>;
  renderOutput: (output: CommandOutput, durationMs: number, json: boolean, context: CliResolvedContext) => void;
  runInteractive: (context: CliResolvedContext) => Promise<{ exitCode: number }>;
}

interface CommanderRunResult {
  exitCode: number;
}

interface GlobalOptions {
  cwd: string;
  json?: boolean;
}

interface JsonOption {
  json?: boolean;
}

function withInvocationContext(base: CliResolvedContext, cwd: string): CliResolvedContext {
  return {
    ...base,
    cwd,
  };
}

function resolveInvocationJson(program: Command, options?: JsonOption): boolean {
  const globals = program.opts<GlobalOptions>();
  return Boolean(options?.json ?? globals.json);
}

function resolveInvocationCwd(program: Command, base: CliResolvedContext): string {
  const globals = program.opts<GlobalOptions>();
  return globals.cwd || base.cwd;
}

function addJsonOption(command: Command): Command {
  return command.option("--json", "emit machine-readable JSON");
}

async function executeWithRendering(
  input: CommandInput,
  context: CliResolvedContext,
  json: boolean,
  api: CommanderAdapterApi,
): Promise<number> {
  const startedAt = context.now();
  const output = await api.execute(input, context);
  const durationMs = context.now() - startedAt;
  api.renderOutput(output, durationMs, json, context);
  if (output.runtime) {
    await output.runtime.blockUntilExit;
  }
  return output.exitCode;
}

export async function runCommanderAdapter(
  argv: readonly string[],
  baseContext: CliResolvedContext,
  api: CommanderAdapterApi,
): Promise<CommanderRunResult> {
  const program = new Command();
  let exitCode = 0;
  program.exitOverride();

  const runCommand = async (input: CommandInput, options?: JsonOption): Promise<void> => {
    const cwd = resolveInvocationCwd(program, baseContext);
    const json = resolveInvocationJson(program, options);
    const commandContext = withInvocationContext(baseContext, cwd);
    const commandInput = json
      ? {
          ...input,
          options: {
            ...input.options,
            json: true,
          },
        }
      : input;
    const commandExitCode = await executeWithRendering(commandInput, commandContext, json, api);
    if (commandExitCode !== 0) {
      exitCode = commandExitCode;
    }
  };

  program
    .name("harness")
    .description("Unified .harness source-of-truth manager for AI agent provider configs")
    .version(packageJson.version ?? "0.0.0")
    .option("--cwd <path>", "working directory", baseContext.cwd)
    .option("--interactive", "force interactive mode when available")
    .option("--no-interactive", "disable interactive mode")
    .option("--json", "emit machine-readable JSON");

  addJsonOption(
    program
      .command("init")
      .description("Initialize .harness structure and state files")
      .option("--force", "overwrite an existing .harness workspace", false)
      .option("--preset <id>", "apply a bundled or local preset after initialization")
      .option(
        "--delegate <provider>",
        `launch delegated prompt authoring with a provider CLI (${providerIdSchema.options.join(", ")})`,
      )
      .option("--u-haul", "import legacy provider assets into canonical .harness sources, then apply", false)
      .option(
        "--u-haul-precedence <provider>",
        `select primary provider precedence for u-haul (${U_HAUL_DEFAULT_PRECEDENCE.join(", ")})`,
      )
      .action(
        async (options: {
          force: boolean;
          preset?: string;
          delegate?: string;
          uHaul?: boolean;
          uHaulPrecedence?: string;
          json?: boolean;
        }) => {
          await runCommand(
            {
              command: "init",
              options: {
                force: options.force,
                preset: options.preset,
                delegate: options.delegate,
                uHaul: options.uHaul,
                uHaulPrecedence: options.uHaulPrecedence,
                json: options.json,
              },
            },
            options,
          );
        },
      ),
  );

  const presetCommand = program.command("preset").description("List, inspect, and apply presets");

  addJsonOption(
    presetCommand
      .command("list")
      .description("List available presets")
      .option("--registry <registry>", "list presets from a configured registry")
      .action(async (options: { registry?: string; json?: boolean }) => {
        await runCommand(
          {
            command: "preset.list",
            options: {
              registry: options.registry,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    presetCommand
      .command("describe")
      .description("Describe a preset")
      .argument("<preset-id>", "preset id")
      .option("--registry <registry>", "load the preset from a configured registry")
      .action(async (presetId: string, options: { registry?: string; json?: boolean }) => {
        await runCommand(
          {
            command: "preset.describe",
            args: {
              presetId,
            },
            options: {
              registry: options.registry,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    presetCommand
      .command("apply")
      .description("Apply a preset to the current workspace")
      .argument("<preset-id>", "preset id")
      .option("--registry <registry>", "load the preset from a configured registry")
      .action(async (presetId: string, options: { registry?: string; json?: boolean }) => {
        await runCommand(
          {
            command: "preset.apply",
            args: {
              presetId,
            },
            options: {
              registry: options.registry,
            },
          },
          options,
        );
      }),
  );

  const skillCommand = program.command("skill").description("Discover and import third-party skills safely");

  addJsonOption(
    skillCommand
      .command("find")
      .description("Search third-party skills")
      .argument("<query...>", "search query")
      .action(async (queryParts: string[], options: JsonOption) => {
        const query = queryParts.join(" ").trim();
        await runCommand(
          {
            command: "skill.find",
            args: {
              query,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    skillCommand
      .command("import")
      .description("Import a third-party skill into .harness/src/skills")
      .argument("<source>", "skills source (owner/repo, URL, or local path)")
      .requiredOption("--skill <upstream-skill>", "upstream skill id to import")
      .option("--as <harness-id>", "target harness skill id")
      .option("--replace", "replace an existing target skill", false)
      .option("--allow-unsafe", "allow importing non-pass audited skills", false)
      .option("--allow-unaudited", "allow importing skills without published audits", false)
      .action(
        async (
          source: string,
          options: {
            skill: string;
            as?: string;
            replace?: boolean;
            allowUnsafe?: boolean;
            allowUnaudited?: boolean;
            json?: boolean;
          },
        ) => {
          await runCommand(
            {
              command: "skill.import",
              args: {
                source,
              },
              options: {
                skill: options.skill,
                as: options.as,
                replace: options.replace,
                allowUnsafe: options.allowUnsafe,
                allowUnaudited: options.allowUnaudited,
              },
            },
            options,
          );
        },
      ),
  );

  const providerCommand = program.command("provider").description("Enable or disable providers");

  addJsonOption(
    providerCommand
      .command("enable")
      .argument("<provider>", `provider id (${providerIdSchema.options.join(", ")})`)
      .description("Enable a provider")
      .action(async (provider: string, options: JsonOption) => {
        await runCommand(
          {
            command: "provider.enable",
            args: {
              provider,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    providerCommand
      .command("disable")
      .argument("<provider>", `provider id (${providerIdSchema.options.join(", ")})`)
      .description("Disable a provider")
      .action(async (provider: string, options: JsonOption) => {
        await runCommand(
          {
            command: "provider.disable",
            args: {
              provider,
            },
          },
          options,
        );
      }),
  );

  const behaviorCommand = program
    .command("behavior")
    .description("Manage behavior values that fill {{behavior.*}} placeholders");

  addJsonOption(
    behaviorCommand
      .command("set")
      .argument("<key>", "behavior key defined in .harness/behavior.map.yaml")
      .argument("<value>", "one of the key's allowed values")
      .description("Set a behavior value in .harness/behavior.yaml")
      .action(async (key: string, value: string, options: JsonOption) => {
        await runCommand(
          {
            command: "behavior.set",
            args: {
              key,
              value,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    behaviorCommand
      .command("show")
      .description("Show resolved behavior values")
      .action(async (options: JsonOption) => {
        await runCommand({ command: "behavior.show" }, options);
      }),
  );

  const registryCommand = program.command("registry").description("Manage registries and pull imported entities");

  addJsonOption(
    registryCommand
      .command("list")
      .description("List configured registries")
      .action(async (options: JsonOption) => {
        await runCommand({ command: "registry.list" }, options);
      }),
  );

  addJsonOption(
    registryCommand
      .command("validate")
      .description("Validate a git registry repository structure and metadata")
      .option("--path <dir>", "registry repository path")
      .option("--root <relative>", "registry root path inside repository", ".")
      .action(async (options: { path?: string; root?: string; json?: boolean }) => {
        await runCommand(
          {
            command: "registry.validate",
            options: {
              path: options.path,
              root: options.root,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    registryCommand
      .command("add")
      .description("Add a git registry")
      .argument("<name>", "registry id")
      .requiredOption("--git-url <url>", "git remote url")
      .option("--ref <ref>", "git branch/tag/ref to track", "main")
      .option("--root <path>", "root path inside the git repository")
      .option("--token-env <name>", "environment variable name containing registry token")
      .action(
        async (
          name: string,
          options: {
            gitUrl: string;
            ref?: string;
            root?: string;
            tokenEnv?: string;
            json?: boolean;
          },
        ) => {
          await runCommand(
            {
              command: "registry.add",
              args: {
                name,
              },
              options: {
                gitUrl: options.gitUrl,
                ref: options.ref,
                root: options.root,
                tokenEnv: options.tokenEnv,
              },
            },
            options,
          );
        },
      ),
  );

  addJsonOption(
    registryCommand
      .command("remove")
      .description("Remove a configured registry")
      .argument("<name>", "registry id")
      .action(async (name: string, options: JsonOption) => {
        await runCommand(
          {
            command: "registry.remove",
            args: {
              name,
            },
          },
          options,
        );
      }),
  );

  const registryDefaultCommand = registryCommand.command("default").description("Manage default registry");

  addJsonOption(
    registryDefaultCommand
      .command("show")
      .description("Show the current default registry")
      .action(async (options: JsonOption) => {
        await runCommand({ command: "registry.default.show" }, options);
      }),
  );

  addJsonOption(
    registryDefaultCommand
      .command("set")
      .description("Set the default registry")
      .argument("<name>", "registry id")
      .action(async (name: string, options: JsonOption) => {
        await runCommand(
          {
            command: "registry.default.set",
            args: {
              name,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    registryCommand
      .command("pull")
      .description("Refresh imported entities from configured registries")
      .argument("[entity-type]", CLI_ENTITY_TYPES.join("|"))
      .argument("[id]", "entity id")
      .option("--registry <registry>", "limit pull to one registry")
      .option("--force", "overwrite locally modified imported sources", false)
      .action(
        async (
          entityType: string | undefined,
          id: string | undefined,
          options: { registry?: string; force?: boolean; json?: boolean },
        ) => {
          await runCommand(
            {
              command: "registry.pull",
              args: {
                entityType,
                id,
              },
              options: {
                registry: options.registry,
                force: options.force,
              },
            },
            options,
          );
        },
      ),
  );

  const addCommand = program.command("add").description("Add source entities under .harness/src");

  addJsonOption(
    addCommand
      .command("prompt-section")
      .description("Create a prompt-section entity (composed into the system prompt)")
      .argument("<section-id>", "prompt-section id")
      .option("--registry <registry>", "registry id (defaults to configured default/local)")
      .option("--target <dir>", "monorepo directory to place generated artifacts under (e.g. packages/web)")
      .action(async (sectionId: string, options: { registry?: string; target?: string; json?: boolean }) => {
        await runCommand(
          {
            command: "add.prompt-section",
            args: {
              sectionId,
            },
            options: {
              registry: options.registry,
              target: options.target,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    addCommand
      .command("skill")
      .description("Create a skill entity")
      .argument("<skill-id>", "skill id")
      .option("--registry <registry>", "registry id (defaults to configured default/local)")
      .option("--target <dir>", "monorepo directory to place generated artifacts under (e.g. packages/web)")
      .action(async (skillId: string, options: { registry?: string; target?: string; json?: boolean }) => {
        await runCommand(
          {
            command: "add.skill",
            args: {
              skillId,
            },
            options: {
              registry: options.registry,
              target: options.target,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    addCommand
      .command("mcp")
      .description("Create an MCP config entity")
      .argument("<config-id>", "MCP config id")
      .option("--registry <registry>", "registry id (defaults to configured default/local)")
      .option("--target <dir>", "monorepo directory to place generated artifacts under (e.g. packages/web)")
      .action(async (configId: string, options: { registry?: string; target?: string; json?: boolean }) => {
        await runCommand(
          {
            command: "add.mcp",
            args: {
              configId,
            },
            options: {
              registry: options.registry,
              target: options.target,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    addCommand
      .command("subagent")
      .description("Create a subagent entity")
      .argument("<subagent-id>", "subagent id")
      .option("--registry <registry>", "registry id (defaults to configured default/local)")
      .option("--target <dir>", "monorepo directory to place generated artifacts under (e.g. packages/web)")
      .action(async (subagentId: string, options: { registry?: string; target?: string; json?: boolean }) => {
        await runCommand(
          {
            command: "add.subagent",
            args: {
              subagentId,
            },
            options: {
              registry: options.registry,
              target: options.target,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    addCommand
      .command("hook")
      .description("Create a lifecycle hook entity")
      .argument("<hook-id>", "hook id")
      .option("--registry <registry>", "registry id (defaults to configured default/local)")
      .option("--target <dir>", "monorepo directory to place generated artifacts under (e.g. packages/web)")
      .action(async (hookId: string, options: { registry?: string; target?: string; json?: boolean }) => {
        await runCommand(
          {
            command: "add.hook",
            args: {
              hookId,
            },
            options: {
              registry: options.registry,
              target: options.target,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    addCommand
      .command("settings")
      .description("Create a provider settings entity")
      .argument("<provider>", `provider id (${providerIdSchema.options.join(", ")})`)
      .option("--registry <registry>", "registry id (defaults to configured default/local)")
      .action(async (provider: string, options: { registry?: string; json?: boolean }) => {
        await runCommand(
          {
            command: "add.settings",
            args: {
              provider,
            },
            options: {
              registry: options.registry,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    addCommand
      .command("command")
      .description("Create a command entity")
      .argument("<command-id>", "command id")
      .option("--registry <registry>", "registry id (defaults to configured default/local)")
      .option("--target <dir>", "monorepo directory to place generated artifacts under (e.g. packages/web)")
      .action(async (commandId: string, options: { registry?: string; target?: string; json?: boolean }) => {
        await runCommand(
          {
            command: "add.command",
            args: {
              commandId,
            },
            options: {
              registry: options.registry,
              target: options.target,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    program
      .command("remove")
      .description("Remove an existing entity")
      .argument("<entity-type>", CLI_ENTITY_TYPES.join("|"))
      .argument("<id>", "entity id")
      .option("--no-delete-source", "keep scaffolded source files (advanced; may trigger ownership diagnostics)")
      .action(async (entityType: string, id: string, options: { deleteSource: boolean; json?: boolean }) => {
        await runCommand(
          {
            command: "remove",
            args: {
              entityType,
              id,
            },
            options: {
              deleteSource: options.deleteSource,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    program
      .command("validate")
      .description("Validate manifest, ownership, and generation constraints")
      .action(async (options: JsonOption) => {
        await runCommand({ command: "validate" }, options);
      }),
  );

  addJsonOption(
    program
      .command("doctor")
      .description("Inspect workspace schema version health")
      .action(async (options: JsonOption) => {
        await runCommand({ command: "doctor" }, options);
      }),
  );

  addJsonOption(
    program
      .command("migrate")
      .description("Migrate workspace schema to latest supported version")
      .option("--to <target>", "migration target (latest)", "latest")
      .option("--dry-run", "preview migration actions without writing files", false)
      .action(async (options: { to: string; dryRun: boolean; json?: boolean }) => {
        await runCommand(
          {
            command: "migrate",
            options: {
              to: options.to,
              dryRun: options.dryRun,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    program
      .command("plan")
      .description("Show planned create/update/delete operations")
      .action(async (options: JsonOption) => {
        await runCommand({ command: "plan" }, options);
      }),
  );

  addJsonOption(
    program
      .command("apply")
      .description("Apply planned operations and write managed outputs")
      .action(async (options: JsonOption) => {
        await runCommand({ command: "apply" }, options);
      }),
  );

  addJsonOption(
    program
      .command("watch")
      .description("Watch source files and apply on changes")
      .option("--debounce <ms>", "debounce window in milliseconds", "250")
      .action(async (options: { debounce: string; json?: boolean }) => {
        const json = resolveInvocationJson(program, options);
        await runCommand(
          {
            command: "watch",
            options: {
              debounceMs: options.debounce,
              json,
            },
          },
          options,
        );
      }),
  );

  addJsonOption(
    program
      .command("docs")
      .description("Browse and search harness documentation")
      .argument("[topic]", "topic id to display")
      .option("--search <query>", "search query to filter documentation")
      .action(async (topic: string | undefined, options: { search?: string; json?: boolean }) => {
        await runCommand(
          {
            command: "docs",
            args: { topic },
            options: { search: options.search },
          },
          options,
        );
      }),
  );

  addJsonOption(
    program
      .command("ui")
      .description("Launch interactive prompt mode")
      .action(async () => {
        const cwd = resolveInvocationCwd(program, baseContext);
        const invocationContext = withInvocationContext(baseContext, cwd);
        ensureInteractiveFeasible({
          isTty: invocationContext.isTty,
          isCi: invocationContext.isCi,
        });

        const result = await api.runInteractive(invocationContext);
        if (result.exitCode !== 0) {
          exitCode = result.exitCode;
        }
      }),
  );

  program.action(async (options: JsonOption) => {
    await runCommand({ command: "default.plan" }, options);
  });

  // Commander parseAsync expects argv in [node, script, ...args] form.
  try {
    await program.parseAsync(["harness", "harness", ...argv]);
  } catch (error) {
    if (error instanceof CommanderError) {
      return { exitCode: error.exitCode };
    }
    throw error;
  }

  return { exitCode };
}
