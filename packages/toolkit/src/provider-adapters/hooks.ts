import type {
  CanonicalHook,
  CanonicalHookCommandHandler,
  CanonicalHookEvent,
  ProviderId,
  ProviderOverride,
} from "../types.js";
import { normalizeRelativePath, stableStringify } from "../utils.js";
import { getHookEventCapability } from "./hook-capabilities.js";

export function resolveHookTargetPath(
  provider: ProviderId,
  defaultTargetPath: string,
  hookIds: ReadonlyArray<string>,
  overrideByEntity?: ReadonlyMap<string, ProviderOverride | undefined>,
): string {
  const targets = new Set<string>();

  for (const hookId of hookIds) {
    const override = overrideByEntity?.get(hookId);
    if (override?.targetPath) {
      targets.add(normalizeRelativePath(override.targetPath));
    }
  }

  if (targets.size > 1) {
    throw new Error(
      `HOOK_TARGET_CONFLICT: conflicting hook targetPath overrides for provider '${provider}': ${[...targets].join(", ")}`,
    );
  }

  if (targets.size === 1) {
    return [...targets][0] as string;
  }

  return normalizeRelativePath(defaultTargetPath);
}

export function renderClaudeHookSettings(hooks: ReadonlyArray<CanonicalHook>): string {
  return stableStringify({ hooks: renderGroupedHookEvents(hooks, "claude", renderClaudeCommand) });
}

export function renderAntigravityHooks(hooks: CanonicalHook[]) {
  return stableStringify(
    Object.fromEntries(
      hooks.map((hook) => {
        const events = renderGroupedHookEvents([hook], "antigravity", (entity, handler) => {
          if (handler.cwd || handler.env || handler.statusMessage) {
            handleUnsupported(entity, "antigravity", "cwd/env/statusMessage on command handler");
            return undefined;
          }
          const command = portableCommand(entity, handler, "antigravity");
          return command ? { type: "command", command, timeout: handler.timeoutSec ?? handler.timeout } : undefined;
        });
        return [
          hook.id,
          Object.fromEntries(
            Object.entries(events).map(([event, groups]) => [
              event,
              event === "PreToolUse" || event === "PostToolUse" ? groups : groups.flatMap((group) => group.hooks),
            ]),
          ),
        ];
      }),
    ),
  );
}

export function renderCopilotHookConfig(hooks: ReadonlyArray<CanonicalHook>): string {
  const events: Record<string, Array<Record<string, unknown>>> = {};

  for (const hook of hooks) {
    for (const [eventName, handlers] of Object.entries(hook.events) as Array<
      [CanonicalHookEvent, CanonicalHook["events"][CanonicalHookEvent]]
    >) {
      const eventCapability = getHookEventCapability("copilot", eventName);
      if (!eventCapability) {
        handleUnsupported(hook, "copilot", `event '${eventName}'`);
        continue;
      }

      if (!handlers || handlers.length === 0) {
        continue;
      }

      for (const handler of handlers) {
        if (handler.type !== "command") {
          handleUnsupported(hook, "copilot", `handler type '${handler.type}'`);
          continue;
        }

        if (handler.matcher) {
          handleUnsupported(hook, "copilot", "matcher");
          continue;
        }

        const rendered = renderCopilotCommand(hook, handler);
        if (!rendered) {
          handleUnsupported(hook, "copilot", "command fields");
          continue;
        }

        events[eventCapability.nativeEvent] = [...(events[eventCapability.nativeEvent] ?? []), rendered];
      }
    }
  }

  return stableStringify({
    version: 1,
    hooks: events,
  });
}

export function renderCursorHookConfig(hooks: ReadonlyArray<CanonicalHook>): string {
  const events: Record<string, Array<Record<string, unknown>>> = {};

  for (const hook of hooks) {
    for (const [eventName, handlers] of Object.entries(hook.events) as Array<
      [CanonicalHookEvent, CanonicalHook["events"][CanonicalHookEvent]]
    >) {
      const eventCapability = getHookEventCapability("cursor", eventName);
      if (!eventCapability) {
        handleUnsupported(hook, "cursor", `event '${eventName}'`);
        continue;
      }

      if (!handlers || handlers.length === 0) {
        continue;
      }

      for (const handler of handlers) {
        if (handler.type !== "command") {
          handleUnsupported(hook, "cursor", `handler type '${handler.type}'`);
          continue;
        }

        const rendered = renderCursorCommand(hook, handler);
        if (!rendered) {
          continue;
        }

        events[eventCapability.nativeEvent] = [...(events[eventCapability.nativeEvent] ?? []), rendered];
      }
    }
  }

  return stableStringify({
    version: 1,
    hooks: events,
  });
}

function renderGroupedHookEvents(
  hooks: ReadonlyArray<CanonicalHook>,
  provider: "claude" | "codex" | "antigravity",
  renderCommand: (
    hook: CanonicalHook,
    handler: CanonicalHookCommandHandler,
    event: CanonicalHookEvent,
  ) => Record<string, unknown> | undefined,
): Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>> {
  const events: Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>> = {};

  for (const hook of hooks) {
    for (const [eventName, handlers] of Object.entries(hook.events) as Array<
      [CanonicalHookEvent, CanonicalHook["events"][CanonicalHookEvent]]
    >) {
      const eventCapability = getHookEventCapability(provider, eventName);
      if (!eventCapability) {
        handleUnsupported(hook, provider, `event '${eventName}'`);
        continue;
      }

      if (!handlers || handlers.length === 0) {
        continue;
      }

      const groups = new Map<string | undefined, Array<Record<string, unknown>>>();

      for (const handler of handlers) {
        if (handler.type !== "command") {
          handleUnsupported(hook, provider, `handler type '${handler.type}'`);
          continue;
        }

        if (handler.matcher && !eventCapability.matcher) {
          handleUnsupported(hook, provider, `matcher on event '${eventName}'`);
          continue;
        }

        const rendered = renderCommand(hook, handler, eventName);
        if (!rendered) {
          continue;
        }

        const groupKey = handler.matcher?.trim() || undefined;
        const entry = groups.get(groupKey) ?? [];
        entry.push(rendered);
        groups.set(groupKey, entry);
      }

      if (groups.size === 0) {
        continue;
      }

      const groupEntries = [...groups].map(([matcher, hooks]) =>
        matcher === undefined ? { hooks } : { matcher, hooks },
      );

      events[eventCapability.nativeEvent] = [...(events[eventCapability.nativeEvent] ?? []), ...groupEntries];
    }
  }

  return events;
}

export function renderCodexHookConfigObject(hooks: ReadonlyArray<CanonicalHook>): Record<string, unknown> | undefined {
  const events = renderGroupedHookEvents(hooks, "codex", renderCodexHookCommand);

  if (Object.keys(events).length === 0) {
    return undefined;
  }

  return {
    features: {
      hooks: true,
    },
    hooks: events,
  };
}

function renderCodexHookCommand(
  hook: CanonicalHook,
  handler: CanonicalHookCommandHandler,
  event: CanonicalHookEvent,
): Record<string, unknown> | undefined {
  if (handler.cwd) {
    handleUnsupported(hook, "codex", "'cwd' on command handler");
    return undefined;
  }
  if (handler.env) {
    handleUnsupported(hook, "codex", "'env' on command handler");
    return undefined;
  }

  const { linux, mac, windows } = platformCommands(handler);
  if (!linux || linux !== mac || !windows) {
    handleUnsupported(hook, "codex", "platform-specific commands without a common Unix command and a Windows command");
    return undefined;
  }
  const output: Record<string, unknown> = { type: "command", command: linux };
  if (windows !== linux) output.command_windows = windows;
  const timeout = handler.timeout ?? handler.timeoutSec;
  if (timeout) {
    if ((event === "session_end" || event === "interrupt") && timeout > 3) {
      handleUnsupported(hook, "codex", "timeout greater than 3 seconds on " + event);
      return undefined;
    }
    output.timeout = timeout;
  }
  if (handler.statusMessage) {
    output.statusMessage = handler.statusMessage;
  }

  return output;
}

function renderClaudeCommand(
  hook: CanonicalHook,
  handler: CanonicalHookCommandHandler,
): Record<string, unknown> | undefined {
  if (handler.cwd || handler.env) {
    handleUnsupported(hook, "claude", "cwd/env on command handler");
    return undefined;
  }

  const command = portableCommand(hook, handler, "claude");
  if (!command) {
    return undefined;
  }

  const output: Record<string, unknown> = {
    type: "command",
    command,
  };

  if (handler.statusMessage) output.statusMessage = handler.statusMessage;
  const timeout = handler.timeout ?? handler.timeoutSec;
  if (timeout) {
    output.timeout = timeout;
  }

  return output;
}

function renderCopilotCommand(
  hook: CanonicalHook,
  handler: CanonicalHookCommandHandler,
): Record<string, unknown> | undefined {
  if (handler.statusMessage) {
    handleUnsupported(hook, "copilot", "'statusMessage' on command handler");
    return undefined;
  }

  const bash = handler.bash ?? handler.linux ?? handler.osx ?? handler.command;
  const powershell = handler.powershell ?? handler.windows ?? handler.command;

  if (!bash && !powershell) {
    return undefined;
  }

  const output: Record<string, unknown> = {
    type: "command",
  };

  if (bash) {
    output.bash = bash;
  }

  if (powershell) {
    output.powershell = powershell;
  }

  if (handler.cwd) {
    output.cwd = handler.cwd;
  }
  if (handler.env) {
    output.env = handler.env;
  }

  const timeoutSec = handler.timeoutSec ?? handler.timeout;
  if (timeoutSec) {
    output.timeoutSec = timeoutSec;
  }

  return output;
}

function renderCursorCommand(
  hook: CanonicalHook,
  handler: CanonicalHookCommandHandler,
): Record<string, unknown> | undefined {
  if (handler.statusMessage) {
    handleUnsupported(hook, "cursor", "'statusMessage' on command handler");
    return undefined;
  }
  if (handler.cwd) {
    handleUnsupported(hook, "cursor", "'cwd' on command handler");
    return undefined;
  }
  if (handler.env) {
    handleUnsupported(hook, "cursor", "'env' on command handler");
    return undefined;
  }

  const command = resolveGenericCommand(handler);
  if (!command) {
    handleUnsupported(hook, "cursor", "command fields");
    return undefined;
  }

  const output: Record<string, unknown> = { command };

  if (handler.matcher) {
    output.matcher = handler.matcher;
  }

  const timeout = handler.timeout ?? handler.timeoutSec;
  if (timeout) {
    output.timeout = timeout;
  }

  return output;
}

function platformCommands(handler: CanonicalHookCommandHandler) {
  return {
    linux: handler.linux ?? handler.bash ?? handler.command,
    mac: handler.osx ?? handler.bash ?? handler.command,
    windows: handler.windows ?? handler.powershell ?? handler.command,
  };
}

function portableCommand(
  hook: CanonicalHook,
  handler: CanonicalHookCommandHandler,
  provider: "claude" | "antigravity",
) {
  const { linux, mac, windows } = platformCommands(handler);
  if (!linux || linux !== mac || linux !== windows) {
    handleUnsupported(hook, provider, "divergent or incomplete platform-specific commands");
    return undefined;
  }
  return linux;
}

function resolveGenericCommand(handler: CanonicalHookCommandHandler): string | undefined {
  return handler.command ?? handler.bash ?? handler.linux ?? handler.osx ?? handler.powershell ?? handler.windows;
}

function handleUnsupported(hook: CanonicalHook, provider: ProviderId, capability: string): void {
  if (hook.mode === "best_effort") {
    hook.onUnsupported?.(capability);
    return;
  }

  throw new Error(
    `HOOK_EVENT_UNSUPPORTED: provider '${provider}' does not support ${capability} used by hook '${hook.id}'`,
  );
}
