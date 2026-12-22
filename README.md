# Codex plugin for Antigravity

A thin [Antigravity](https://antigravity.google) plugin that lets agents use your local [Codex CLI](https://learn.chatgpt.com/docs/codex/cli) as MCP tools.

It bundles one stdio MCP server, `codex-appserver`. Antigravity exposes it as `codex_codex-appserver`. The server re-creates the tool surface of the removed `codex mcp-server` ([openai/codex#42993](https://github.com/openai/codex/pull/42993)) on top of `codex app-server`, which is the replacement the [Codex docs](https://learn.chatgpt.com/docs/developer-commands?surface=cli) recommend.

## Prerequisites

- Node.js 18 or later.
- The Codex CLI. On macOS or Linux, install it with the command below (the same command also updates it):

  ```bash
  curl -fsSL https://chatgpt.com/codex/install.sh | sh
  ```

- Sign in with `codex login`, and check with `codex login status`.

## Install

```bash
agy plugin install https://github.com/theJingqiZhou/codex-plugin-agy
```

Or clone this repository into `~/.gemini/config/plugins/codex/` (global) or `.agents/plugins/codex/` (one workspace).

## Tools

| Tool | Arguments |
|---|---|
| `codex` | `prompt` (required), `model`, `cwd`, `approval-policy` (`on-request` or `never`), `sandbox` (`read-only`, `workspace-write`, `danger-full-access`), `config`, `base-instructions`, `developer-instructions`, `compact-prompt` |
| `codex-reply` | `prompt` (required), `threadId` (`conversationId` is accepted but deprecated) |

Both return text `content` plus `structuredContent: { threadId, content }`, matching the original `codex mcp-server`.

## Behavior

- **Approvals:** the original server sent approval requests to the MCP client through elicitation. This bridge auto-accepts them instead. When `approval-policy` is omitted, it defaults to `on-request`.
  - Use `sandbox: "read-only"` or `approval-policy: "never"` for read-only work.
  - Set `CODEX_APPROVAL=never` to auto-decline every request.
- **Environment variables:**
  - `CODEX_TURN_TIMEOUT_MS`: turn timeout (default 30 minutes).
  - `CODEX_BIN`: path to the `codex` binary.
- **Stability:** the Codex docs describe `codex app-server` as primarily for development and debugging, and it may change without notice. Re-test after Codex upgrades.

## Validate

```bash
agy plugin validate --strict .
```

## License and trademarks

- **Code:** Apache-2.0 (see [LICENSE](LICENSE)). The tool names and argument schemas mirror the Apache-2.0 [openai/codex](https://github.com/openai/codex) `codex mcp-server`.
- **Trademarks:** this is an unofficial community plugin, not affiliated with or endorsed by OpenAI. "Codex", "OpenAI" and the Codex mark in `assets/logo.svg` are trademarks of OpenAI. The logo comes from OpenAI's brand assets and is subject to OpenAI's brand guidelines, not to this repository's license.
