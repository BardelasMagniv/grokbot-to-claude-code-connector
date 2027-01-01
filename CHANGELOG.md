# Changelog

## 1.3.0

- Add optional Codex Cloud mode: `start_session` with `engine: "codex"` and `codex_mode: "cloud"` starts `codex exec --cloud` with the chosen model and effort. Follow-ups, mid-turn steering, stop and session-only model changes go through `codex resume --cloud` in a detached tmux session. `get_session` reports the model and effort shown in that terminal view. Diff and approvals return a structured unsupported result with the reason. Local Codex stays the default. Requires Codex CLI 0.175.0 or newer and tmux.

- Add local OpenCode, pi and omp engines. Starts run in an isolated clone or allowed worktree. Follow-ups, model changes, stop, conversation reads and diffs use `opencode serve` or pi/omp RPC.
- Keep the original 14 tools, Claude Code defaults (`opus` is unchanged; permission mode still defaults to `auto`) and `ENGINE_ORDER=claude,codex`.
- `engine_status` reports installed version and auth for the new engines. Unsupported controls still return a structured reason.
- Run Codex sessions locally with `codex exec` in an isolated clone, so `model` and `effort` are applied per session and as defaults. Effort adds `ultra`, the highest Codex level.
- `get_session` reports the model and effort confirmed from the Codex session record, plus status, conversation and diff for local Codex sessions.
- Add follow-ups (`codex exec resume`, queued while a turn runs), stop, archive and model changes for local Codex sessions. Legacy Codex Cloud task IDs stay readable and return a clear unsupported result for controls.
- List Codex models with their supported efforts in `get_default_model` and `engine_status`.

## 1.2.0

- Add optional Claude Code ultracode and dynamic workflow controls on the existing tools. Defaults stay off, and Claude, Codex and Grok Build tool names and ordinary starts are unchanged.
- `start_session` accepts `ultracode` and `workflow`. `send_message` rejects `workflow: true` because follow-ups go through `claude -p`, and the `ultracode` keyword does not start a workflow that way. `set_session_model` and `set_default_model` accept effort `ultracode`. Default ultracode is a separate boolean and stays off unless set.
- `send_slash_command` can queue bundled or saved workflows such as `deep-research`. `get_session` accepts `workflows` and only confirms that `/workflows` was queued. The CLI does not return workflow progress text.
- Codex and Grok Build return a clear not-supported result for these options.

## 1.1.0

- Add Grok Build as a third engine, controlled with `CURSOR_API_KEY` and the Cloud Agents API. The engine stays disabled with a clear error until the key is set.
- Reuse the existing 14 tools. Optional parameters add conversation reads, artifact lookup, wait-for-completion, batch status, labels and status filters, compact lists, start idempotency, Grok follow-ups, stop, archive and permanent delete.
- Keep Claude Code and Codex tool names, defaults and CLI behaviour unchanged. `ENGINE_ORDER` still defaults to `claude,codex`.
- Document setup, environment variables and a per-engine capability table.

## 1.0.0

- Initial release for Claude Code cloud sessions and Codex Cloud tasks.
