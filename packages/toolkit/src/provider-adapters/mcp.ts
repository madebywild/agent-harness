import type { CanonicalMcpConfig, ProviderId } from "../types.js";
import { deepEqual } from "../utils.js";

export function mergeMcpServers(
  configs: ReadonlyArray<CanonicalMcpConfig>,
  provider?: ProviderId,
): Record<string, unknown> {
  const merged: Record<string, unknown> = Object.create(null);

  for (const config of configs) {
    const servers = extractServers(config.json);
    for (const [serverId, rawServerValue] of Object.entries(servers)) {
      const serverValue = projectMcpServer(rawServerValue, provider, serverId);
      if (serverId in merged && !deepEqual(merged[serverId], serverValue)) {
        throw new Error(`MCP server '${serverId}' has conflicting definitions across configs`);
      }
      merged[serverId] = serverValue;
    }
  }

  return Object.fromEntries(Object.entries(merged).sort(([left], [right]) => left.localeCompare(right)));
}

function projectMcpServer(raw: unknown, provider: ProviderId | undefined, id: string): unknown {
  const normalized = normalizeMcpServerUrlField(raw);
  if (!provider || provider === "cursor" || provider === "copilot") return normalized;
  const fail = (field: string): never => {
    throw new Error("MCP_PROJECTION_UNSUPPORTED: " + provider + " server '" + id + "' cannot represent " + field);
  };
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) return fail("non-object server");
  const { type, ...server } = normalized as Record<string, unknown>;
  if (
    typeof server.url === "string" &&
    raw &&
    typeof raw === "object" &&
    "serverUrl" in raw &&
    raw.serverUrl !== server.url
  )
    return fail("conflicting endpoint aliases");
  const remote = Object.hasOwn(server, "url");
  if (remote === Object.hasOwn(server, "command")) return fail("ambiguous or missing transport");
  const endpoint = remote ? server.url : server.command;
  if (typeof endpoint !== "string" || !endpoint.trim()) return fail("empty or invalid command or URL");
  if (
    type !== undefined &&
    type !== (remote ? "http" : "stdio") &&
    !(provider === "claude" && remote && type === "sse")
  )
    return fail("transport " + String(type));
  if (remote && ["env", "env_vars", "args", "cwd"].some((k) => k in server))
    return fail("stdio fields on a remote server");
  if (
    !remote &&
    [
      "headers",
      "http_headers",
      "env_http_headers",
      "bearer_token_env_var",
      "http_headers_helper",
      "headersHelper",
      "oauth",
    ].some((k) => k in server)
  )
    return fail("HTTP headers on stdio");
  for (const key of ["headers", "env", "http_headers", "env_http_headers"]) {
    if (
      server[key] !== undefined &&
      (!server[key] ||
        typeof server[key] !== "object" ||
        Array.isArray(server[key]) ||
        Object.values(server[key] as object).some((v) => typeof v !== "string"))
    )
      return fail("invalid " + key);
  }
  if (server.args !== undefined && (!Array.isArray(server.args) || !server.args.every((v) => typeof v === "string")))
    return fail("invalid args");
  for (const field of ["http_headers_helper", "headersHelper"]) {
    if (field in server && (typeof server[field] !== "string" || !server[field].trim()))
      return fail("invalid HTTP header helper");
  }
  if ("oauth" in server) {
    const fields =
      provider === "codex"
        ? ["client_id", "client_secret", "callback_port", "callback_url"]
        : provider === "antigravity"
          ? ["clientId", "clientSecret"]
          : ["clientId", "callbackPort", "authServerMetadataUrl", "scopes"];
    if (!isRecord(server.oauth) || Object.keys(server.oauth).some((key) => !fields.includes(key)))
      return fail("OAuth fields");
  }
  if ("tools" in server && (provider === "codex" || provider === "antigravity")) {
    const fields = provider === "codex" ? ["approval_mode", "output_token_limit"] : ["eager", "background"];
    if (
      !isRecord(server.tools) ||
      Object.values(server.tools).some(
        (tool) => !isRecord(tool) || Object.keys(tool).some((key) => !fields.includes(key)),
      )
    )
      return fail("per-tool policy");
  }
  if (provider === "claude" && remote) {
    const headers: Record<string, string> = { ...(server.headers as Record<string, string>) };
    function addHeader(name: string, value: string) {
      if (Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase()))
        return fail("duplicate header " + name);
      headers[name] = value;
    }
    const reference = (name: unknown) => {
      if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z_0-9]*$/u.test(name))
        return fail("invalid environment variable name");
      return "${" + name + "}";
    };
    for (const [k, v] of Object.entries(server.http_headers ?? {})) addHeader(k, v as string);
    for (const [k, v] of Object.entries(server.env_http_headers ?? {})) addHeader(k, reference(v));
    if (server.bearer_token_env_var !== undefined)
      addHeader("Authorization", "Bearer " + reference(server.bearer_token_env_var));
    delete server.http_headers;
    delete server.env_http_headers;
    delete server.bearer_token_env_var;
    if (Object.keys(headers).length) server.headers = headers;
  }
  if (provider === "antigravity" && JSON.stringify(server).includes("${"))
    return fail("runtime environment interpolation");
  if (provider === "codex") {
    const allowed = [
      "command",
      "url",
      "args",
      "cwd",
      "env",
      "env_vars",
      "headers",
      "http_headers",
      "env_http_headers",
      "bearer_token_env_var",
      "enabled",
      "required",
      "startup_timeout_sec",
      "startup_timeout_ms",
      "tool_timeout_sec",
      "enabled_tools",
      "disabled_tools",
      "scopes",
      "oauth_resource",
      "http_headers_helper",
      "oauth",
      "default_tools_approval_mode",
      "tools",
      "environment_id",
      "omit_tools_from",
      "startup_readiness",
      "supports_parallel_tool_calls",
      "tool_input_schema_max_bytes",
    ];
    for (const key of Object.keys(server)) if (!allowed.includes(key)) return fail(key);
    if ("headers" in server) {
      if (!server.headers || typeof server.headers !== "object" || Array.isArray(server.headers))
        return fail("headers");
      const literal: Record<string, string> = {},
        env: Record<string, string> = {};
      for (const [k, v] of Object.entries(server.headers as Record<string, string>)) {
        const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u.exec(v);
        const bearer = /^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$/iu.exec(v);
        if (k.toLowerCase() === "authorization" && bearer?.[1]) {
          if ("bearer_token_env_var" in server) return fail("duplicate bearer token");
          server.bearer_token_env_var = bearer[1];
        } else if (match?.[1]) env[k] = match[1];
        else if (v.includes("${")) return fail("partial environment interpolation in header " + k);
        else literal[k] = v;
      }
      delete server.headers;
      for (const [key, values] of [
        ["http_headers", literal],
        ["env_http_headers", env],
      ] as const) {
        if (Object.keys(values).length) {
          if (key in server) return fail("duplicate " + key);
          server[key] = values;
        }
      }
    }
    if (!remote && server.env) {
      const literals: Record<string, string> = {};
      const inherited = new Set<string>();
      for (const [key, value] of Object.entries(server.env as Record<string, string>)) {
        if (value === "${" + key + "}") inherited.add(key);
        else if (value.includes("${")) return fail("environment interpolation for " + key);
        else literals[key] = value;
      }
      if (inherited.size) {
        if (
          server.env_vars !== undefined &&
          (!Array.isArray(server.env_vars) || !server.env_vars.every((v) => typeof v === "string"))
        )
          return fail("env_vars");
        server.env_vars = [...new Set([...((server.env_vars as string[]) ?? []), ...inherited])].sort();
        if (Object.keys(literals).length) server.env = literals;
        else delete server.env;
      }
    }
    if (
      [server.url, server.command, ...((server.args as string[]) ?? [])].some(
        (v) => typeof v === "string" && v.includes("${"),
      )
    )
      return fail("runtime interpolation in command, URL or arguments");
    return server;
  }
  const allowed =
    provider === "claude"
      ? ["command", "url", "env", "args", "headers", "headersHelper", "oauth"]
      : [
          "command",
          "url",
          "args",
          "env",
          "cwd",
          "headers",
          "authProviderType",
          "oauth",
          "disabled",
          "enabledTools",
          "disabledTools",
          "tools",
          "timeoutSeconds",
        ];
  for (const key of Object.keys(server)) if (!allowed.includes(key)) return fail(key);
  if (provider === "claude") return remote ? { ...server, type: type ?? "http" } : type ? { ...server, type } : server;
  if (remote) {
    server.serverUrl = server.url;
    delete server.url;
  }
  return server;
}

export function normalizeMcpServerUrlField(server: unknown): unknown {
  if (!server || typeof server !== "object" || Array.isArray(server) || !Object.hasOwn(server, "serverUrl")) {
    return server;
  }

  const { serverUrl, ...rest } = server as Record<string, unknown>;
  return Object.hasOwn(rest, "url") ? rest : { ...rest, url: serverUrl };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function extractServers(json: Record<string, unknown>): Record<string, unknown> {
  if (Object.hasOwn(json, "servers") && Object.hasOwn(json, "mcpServers"))
    throw new Error("Ambiguous MCP config contains both servers and mcpServers");
  const candidate =
    (json.servers as Record<string, unknown> | undefined) ??
    (json.mcpServers as Record<string, unknown> | undefined) ??
    json;

  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("MCP config must be an object or contain 'servers'/'mcpServers' object");
  }

  return candidate;
}
