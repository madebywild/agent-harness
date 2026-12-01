# MCP projection

The adapters merge the canonical `servers` map and compare definitions by server ID after translating each entry. Conflicting definitions stop the plan. Sources can also use an `mcpServers` wrapper or a bare map.

| Provider | Remote endpoint | Headers |
| --- | --- | --- |
| Codex | `url` in a TOML server table | `http_headers`, `env_http_headers`, or `bearer_token_env_var` |
| Claude Code | `type: http` and `url`, or explicitly requested SSE | `headers`, including native environment references |
| Antigravity | `serverUrl` in the `mcpServers` map | `headers` for literals, native auth options where supplied |
| Copilot and Cursor | `url` | Provider JSON payload |

For Codex, a complete `${NAME}` header value becomes a runtime environment reference. An Authorization header of the form `Bearer ${NAME}` becomes `bearer_token_env_var`. A stdio server can inherit a variable of the same name through `env_vars`. The adapter diagnoses unsupported translations before writing any file. Antigravity supports Streamable HTTP and stdio. Claude also supports explicit SSE.


A Codex server can carry native per-tool approval policy and its `http_headers_helper`. Claude accepts `headersHelper` on remote servers. Helpers keep their provider’s execution and trust rules. A projection to a provider with incompatible OAuth or per-tool options reports the affected server before any output is written. [Codex MCP configuration](https://learn.chatgpt.com/docs/config-file/config-reference) [Claude MCP authentication](https://code.claude.com/docs/en/mcp#use-dynamic-headers-for-custom-authentication)
