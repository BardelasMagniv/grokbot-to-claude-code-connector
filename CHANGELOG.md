# Changelog

## 1.1.0

- Add Grok Build as a third engine, controlled with `CURSOR_API_KEY` and the Cloud Agents API. The engine stays disabled with a clear error until the key is set.
- Reuse the existing 14 tools. Optional parameters add conversation reads, artifact lookup, wait-for-completion, batch status, labels and status filters, compact lists, start idempotency, Grok follow-ups, stop, archive and permanent delete.
- Keep Claude Code and Codex tool names, defaults and CLI behaviour unchanged. `ENGINE_ORDER` still defaults to `claude,codex`.
- Document setup, environment variables and a per-engine capability table.

## 1.0.0

- Initial release for Claude Code cloud sessions and Codex Cloud tasks.
