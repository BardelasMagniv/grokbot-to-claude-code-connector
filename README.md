# grokbot-to-claude-code-connector

An Apache-2.0 MCP server for starting and monitoring Claude Code cloud sessions, OpenAI Codex Cloud tasks, Grok Build cloud agents, and local OpenCode, pi and omp sessions. Queue follow-ups, inspect status, attach files and receive signed status events. Any MCP host can use the same 14 tools over stdio or stateless Streamable HTTP.

Claude Code and Codex run the official CLIs under **your server account**. Grok Build uses the Cloud Agents API with `CURSOR_API_KEY`. Work runs in the provider's cloud. Access, usage charges, repository permissions and feature availability follow that account. Claude and Codex need no separate model API key. Grok Build stays disabled until the API key is set.

OpenCode, pi and oh-my-pi (`omp`) run locally on the connector host. Each start uses an isolated Git clone, or a worktree from an allowed checkout. Follow-ups, model changes, stop, conversation reads and diffs stay on that local session.

## Capabilities

| Operation | Claude Code cloud | Codex Cloud | Grok Build |
| --- | --- | --- | --- |
| Start | `claude --cloud` in a Linux PTY | Local `codex exec` in an isolated clone, with `model` and `effort` applied | `POST /v1/agents` with repo, ref, model, prompt, optional images and `autoCreatePR` |
| List | Tracked sessions and picker titles | Local sessions, plus legacy Codex Cloud tasks | `GET /v1/agents` |
| Status | Inferred from picker activity, GitHub PRs and commits | CLI status and available task metadata | Agent plus latest run, mapped to pending/running/finished/error/cancelled/archived |
| Message | Queue via `claude -p … --cloud <id>` | `codex exec resume` on the same thread; queued if a turn is running | Follow-up run, or steer if a run is already active |
| Slash commands | Queued as messages, execution varies. Bundled or saved workflows such as `/deep-research` use the same path | Unsupported | Unsupported; send a follow-up instead |
| Ultracode workflows | Optional `ultracode` / `workflow` on start only. Follow-up `workflow: true` is rejected. `/effort ultracode` can be queued; `/workflows` only confirms the queue | Not supported | Not supported |
| Start attachments | URL or opt-in Git branch | URL or opt-in Git branch | Same URL/Git delivery, plus image URLs or image base64 sent to the API |
| Follow-up attachments | Same delivery as start | Unsupported, nothing uploaded | Same as start |
| Diff | Correlated PR links only | `git diff` against the starting commit, including new files | PR URL and branch from the run git snapshot; no unified diff |
| Model and effort | Launch flags, queued changes for tracked sessions | Per session and as defaults; confirmed from the Codex session record; changeable from the next turn | Model on start from `GET /v1/models`; no mid-session model change |
| Branch and base SHA | Prompt hints, no checkout guarantee | Branch flag, base SHA hint | `startingRef` from `branch` or `base_sha` |
| Stop, archive, approvals | Web UI | Stop and archive supported for local sessions; runs never wait for approval | Cancel run, archive, or permanent delete. No approval endpoint |
| Full conversation | Web UI | From the Codex session record (`include_conversation`) | Last N messages from the conversation API, with run replies as fallback |
| Remaining quota | Caller supplies estimates | Caller supplies estimates | `GET /v1/me` identifies the key; remaining plan quota is not exposed |

CLI help checked with Claude Code 2.1.358 and Codex CLI 0.173.0. Cloud commands and terminal screens can change. A queued message confirms submission only. Claude's local background process controls do not cancel cloud sessions.

## Local engines

| Operation | OpenCode | pi | omp |
| --- | --- | --- | --- |
| Start | `opencode serve` in an isolated workspace, then `POST /session` and `prompt_async` | `pi --mode rpc` | `omp --mode rpc --no-ui` (`OMP_BIN`) |
| Follow-up / steer | `POST /session/{id}/prompt_async` | RPC `steer` while streaming, otherwise `prompt` | Same RPC commands as pi |
| Model and effort | `provider/model` plus `variant`; live switch via `/api/session/{id}/model` when the server supports it | `--model`, `--thinking`, RPC `set_model` and `set_thinking_level` | Same as pi |
| Status and conversation | `/session/{id}`, `/session/status`, `/session/{id}/message` | RPC `get_state` and `get_messages` | Same as pi |
| Diff | OpenCode session diff, else `git diff` in the workspace | `git diff` in the workspace | `git diff` in the workspace |
| Stop / archive | `/session/{id}/abort`, then delete and stop the server | RPC `abort`, then stop the process | Same as pi |
| Approvals | `respond_approval` needs `permission_id`. `OPENCODE_AUTO=true` tries to approve pending requests | Unsupported. Sessions start with `--approve` for project trust | Unsupported. Sessions start with `--auto-approve` |

Checked against OpenCode 1.19.6, pi 1.12.0 and omp 19.9.1. Pass `working_dir` only for a checkout under `CHECKOUT_ALLOWED_DIRS`. Otherwise the connector clones `https://github.com/<repo>.git` into `STATE_DIR`.

## Setup from source

1. Use a Linux host with [Node.js](https://nodejs.org/en/download) 22.12+ and npm. Install Git, Bash and util-linux (`/usr/bin/script`) from your system packages. The PTY implementation targets Linux. On other platforms use a Linux host or VM and connect over HTTP.
2. Install the engines you want using the [Claude Code installer](https://code.claude.com/docs/en/setup) and [Codex CLI installer](https://developers.openai.com/codex/cli/). For Grok Build, create a Cloud Agents API key and set `CURSOR_API_KEY`. Run the following as the account that will run the server. Skip the lines for unused engines.

   ```sh
   node --version
   git --version
   claude --version
   claude auth login
   claude auth status
   codex --version
   codex login
   codex login status
   codex cloud list --json --limit 1
   opencode --version
   pi --version
   omp --version
   ```

3. Connect the target GitHub repository to your provider. Enable [Claude Code on the web](https://claude.ai/code), create a [Codex Cloud environment](https://developers.openai.com/codex/cloud/environments/) for the repository and note its ID, or connect the repository in Grok Build so the Cloud Agents API can clone it. Confirm your account still has access to the CLI cloud workflow. For Claude PR/commit signals install the [GitHub CLI](https://cli.github.com/) and run `gh auth login`. Git delivery also requires a working Git author identity and HTTPS push credentials, for example via `gh auth setup-git`.
4. From this checkout, install dependencies and compile.

   ```sh
   npm ci
   npm run build
   cp .env.example .env
   ```

5. Edit `.env`. Set `DEFAULT_REPO` to your GitHub owner/name or pass `repo` with each start or registration. Codex no longer needs `CODEX_DEFAULT_ENV_ID`; Codex sessions clone the repository locally. Make sure `gh auth login` or Git can read the repository. **Verify that the environment points at that repository.** The environment determines where Codex runs. The connector uses the repository argument for tracking and file delivery. For Grok Build set `CURSOR_API_KEY`. Leave it empty to keep that engine disabled.
6. Choose one transport per process.

   ```sh
   node --env-file=.env dist/index.js --stdio
   # Or, for a shared server
   node --env-file=.env dist/index.js --http
   curl http://127.0.0.1:3917/health
   ```

Stdio is the default. An MCP host normally starts it and sends newline-delimited JSON-RPC on stdin. Diagnostics use stderr. HTTP accepts POST requests at `/mcp` and returns JSON. GET and DELETE on that route return 405. The unauthenticated `/health` returns version, uptime and CLI version-probe availability cached for 30 seconds. It does not check login.

The package bin is `grokbot-to-claude-code-connector`. To use the compiled package locally, run `npm pack` and install that tarball in a client project. Then run `npx --no-install grokbot-to-claude-code-connector --stdio` with environment variables set. The server reads process environment variables. Node's `--env-file` explicitly loads a file. Use absolute paths when the client chooses the working directory.

## Connect a client

### Claude Desktop and Cursor

For [Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers), open Settings → Developer → Edit Config and merge this into `claude_desktop_config.json`. For [Cursor](https://cursor.com/docs/context/mcp), use the same block in `.cursor/mcp.json` or `~/.cursor/mcp.json`. Replace the paths and restart the client. Use a distinct state directory per running stdio process.

```json
{
  "mcpServers": {
    "cloud-coding": {
      "command": "node",
      "args": ["--env-file=/opt/connector/.env", "/opt/connector/dist/index.js", "--stdio"],
      "env": { "STATE_DIR": "/opt/connector/.connector/desktop" }
    }
  }
}
```

### Claude Code

```sh
claude mcp add --transport stdio cloud-coding -- node --env-file=/opt/connector/.env /opt/connector/dist/index.js --stdio
claude mcp list
```

### Grok Bot

In an MCP-enabled bot host, register the stdio command above or configure a Streamable HTTP server named `cloud-coding` with your reachable URL and an `Authorization: Bearer <token>` header. Enable the tools and call `engine_status`. If building the bot with [Grok remote MCP tools](https://docs.x.ai/developers/tools/remote-mcp), supply the endpoint as `server_url` in an MCP tool definition and provide authorization through the host's secret settings. Exact settings depend on the bot integration.

### ChatGPT

Follow the [custom MCP server guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt). Use a public HTTPS endpoint such as `https://connector.example.org/mcp`. Put an authenticated TLS proxy in front of the loopback server. For clients requiring OAuth, terminate OAuth at the proxy, validate the user and inject the connector bearer token upstream. This server has no OAuth endpoints. Never expose an unauthenticated coding server to make discovery work.

In Plugins, add a custom MCP server. In workspaces using the older Apps interface, enable Developer Mode under advanced settings if required and create a custom app/connector. Enter the HTTPS URL, configure matching authentication, scan tools and approve access. Workspace policy and plan may limit write tools. Test with `select_engine` before enabling starts.

### Manus or another MCP client

Use the host's custom MCP settings. Select stdio with the command and arguments above, or Streamable HTTP with the full `/mcp` URL and bearer header. For an SDK client, initialize, send `notifications/initialized`, then call `tools/list`. HTTP clients should accept both `application/json` and `text/event-stream`. See [the smoke script](scripts/smoke.mjs) for both handshakes. A client that supports only legacy SSE needs a different transport.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `STATE_DIR` | `~/.config/grokbot-to-claude-code-connector` | Private writable directory for sessions, webhook queue, model defaults and Git stubs. The example uses `.connector`. |
| `DEFAULT_REPO` | unset | GitHub owner/name or HTTPS GitHub repository URL |
| `CODEX_DEFAULT_ENV_ID` | unset | Codex Cloud environment for starts |
| `CLAUDE_BIN`, `CODEX_BIN`, `GH_BIN` | `claude`, `codex`, `gh` | Executable names on PATH or absolute paths, without arguments |
| `OPENCODE_BIN`, `PI_BIN`, `OMP_BIN` | `opencode`, `pi`, `omp` | Local harness binaries |
| `OPENCODE_AGENT` | unset | Default OpenCode agent for new local sessions |
| `OPENCODE_AUTO` | `true` | Try to approve pending OpenCode permissions automatically |
| `CURSOR_API_KEY` | unset | Grok Build Cloud Agents API key. Empty disables the engine. |
| `CURSOR_API_BASE` | `https://api.cursor.com` | Optional API origin override for tests or proxies |
| `CLAUDE_PERMISSION_MODE` | `auto` | Default permission mode for new Claude Code cloud sessions: `auto`, `acceptEdits`, `default`, `dontAsk`, `plan`. An unsupported value prevents startup. Restart the connector after changing it. |
| `CODEX_HOME` | `~/.codex` | Codex's own home, used to look up model suggestions |
| `MCP_HOST`, `MCP_PORT` | `127.0.0.1`, `3917` | HTTP bind address and port |
| `MCP_AUTH_TOKEN` | unset | HTTP bearer token, overrides file |
| `MCP_TOKEN_FILE` | unset | File containing a plain token, read and trimmed on startup |
| `POLL_INTERVAL_MS` | `180000` | Delay after a poll, 0 disables polling |
| `CLAUDE_IDLE_ATTENTION_MIN` | `10` | Idle minutes before inferring attention may be needed |
| `ENGINE_ORDER` | `claude,codex` | Two to six engines in preferred order. Add `grok`, `opencode`, `pi` or `omp` as needed. |
| `ENGINE_FALLBACK` | `unavailable,exhausted,quota_low` | Comma-separated reasons to skip an engine. Empty disables skipping. |
| `QUOTA_LOW_PCT` | `10` | Inclusive low-quota threshold, integer 0–100 |
| `SIMPLE_TASK_ENGINE` | unset | Put `claude`, `codex` or `grok` first for `simple_task: true` |
| `ATTACHMENT_MODE` | `url` | `off`, `url`, or `git` (URLs plus binary publication) |
| `MAX_ATTACHMENT_MB` | `10` | Combined binary budget in MiB, integer 1–100 |
| `ATTACHMENT_ALLOWED_DIRS` | empty | Colon-separated absolute roots for local files. Empty denies local paths. |
| `CHECKOUT_ALLOWED_DIRS` | empty | Colon-separated absolute roots for Claude checkout overrides. Empty denies overrides. |
| `WEBHOOK_URL` | unset | HTTP(S) receiver. Unset disables delivery. |
| `WEBHOOK_SECRET` | unset | Optional HMAC-SHA256 signing key |

`select_engine` evaluates caller-provided signals. Unknown values do not disqualify an engine. Zero remaining counts as exhausted. For example, use `ENGINE_ORDER=codex,claude`, `SIMPLE_TASK_ENGINE=claude` and `ENGINE_FALLBACK=unavailable,exhausted` to ignore low but nonzero quotas. The tool returns the evaluated order and reasons for skipped engines, or `NO_ENGINE`. It never starts work or changes the explicit engine on a launch.

## Tools

Use these JSON objects as MCP `tools/call` arguments. Replace angle-bracket placeholders with provider IDs or full session URLs. Start calls consume cloud resources.

| Tool | Example arguments |
| --- | --- |
| `engine_status` | `{}` |
| `select_engine` | `{"simple_task":true,"claude_remaining_pct":8,"codex_available":true}` |
| `start_session` | `{"engine":"claude","repo":"sample/project","prompt":"Add a regression test","name":"Parser test","label":"bugfix","model":"sonnet","effort":"high"}` |
| `start_session` | `{"engine":"claude","repo":"sample/project","prompt":"Audit every route","ultracode":true}` |
| `start_session` | `{"engine":"claude","repo":"sample/project","prompt":"Audit every route","workflow":true}` |
| `start_session` | `{"engine":"codex","repo":"sample/project","environment_id":"<env>","branch":"main","attempts":1,"prompt":"Review the parser"}` |
| `start_session` | `{"engine":"grok","repo":"sample/project","branch":"main","prompt":"Add a regression test","auto_create_pr":true,"idempotency_key":"parser-test-1"}` |
| `start_session` | `{"engine":"opencode","repo":"sample/project","prompt":"Add a regression test","model":"anthropic/claude-sonnet-4","effort":"high","agent":"build"}` |
| `start_session` | `{"engine":"pi","repo":"sample/project","prompt":"Add a regression test","model":"anthropic/claude-sonnet-4","effort":"medium"}` |
| `start_session` | `{"engine":"omp","repo":"sample/project","prompt":"Add a regression test","model":"anthropic/claude-sonnet-4"}` |
| `send_message` | `{"engine":"opencode","session_id":"<ses_id>","message":"Also cover empty input"}` |
| `set_session_model` | `{"engine":"pi","session_id":"<id>","model":"openai/gpt-5","effort":"high"}` |
| `stop_session` | `{"engine":"omp","session_id":"<id>"}` |
| `list_sessions` | `{"engine":"codex","limit":10,"env_id":"<env>"}` |
| `list_sessions` | `{"engine":"all","label":"bugfix","status":"running","compact":true}` |
| `get_session` | `{"engine":"codex","session_id":"<task>","include_diff":true,"attempt":1}` |
| `get_session` | `{"engine":"grok","session_id":"<agent>","include_conversation":true,"conversation_limit":10,"include_artifacts":true}` |
| `get_session` | `{"engine":"grok","session_ids":["<agent>","<agent2>"]}` |
| `get_session` | `{"engine":"grok","session_id":"<agent>","wait_ms":60000}` |
| `track_session` | `{"engine":"claude","session_id":"<id>","repo":"sample/project","title":"Parser test","branch":"fix/parser","label":"bugfix"}` |
| `send_message` | `{"engine":"claude","session_id":"<id>","message":"Also cover empty input"}` |
| `send_slash_command` | `{"engine":"claude","session_id":"<id>","command":"/compact"}` |
| `send_slash_command` | `{"engine":"claude","session_id":"<id>","command":"deep-research","args":"What changed in the Node.js permission model?"}` |
| `get_session` | `{"engine":"claude","session_id":"<id>","workflows":true}` |
| `get_default_model` | `{}` |
| `set_default_model` | `{"engine":"claude","model":"sonnet","effort":"medium"}` |
| `set_default_model` | `{"engine":"claude","model":"sonnet","ultracode":true}` |
| `set_session_model` | `{"engine":"claude","session_id":"<id>","model":"opus"}` |
| `set_session_model` | `{"engine":"claude","session_id":"<id>","model":"opus","effort":"ultracode"}` |
| `respond_approval` | `{"engine":"claude","session_id":"<id>","decision":"deny"}` |
| `stop_session` | `{"engine":"codex","session_id":"<task>"}` |
| `archive_session` | `{"engine":"claude","session_id":"<id>"}` |

`list_sessions` defaults to every configured engine. Grok Build is listed when `CURSOR_API_KEY` is set; otherwise the `grok` block reports that the engine is disabled. Local OpenCode, pi and omp blocks list sessions tracked by this connector. Pass the returned Codex or Grok `cursor` to fetch another page. Optional `label`, `status` and `compact` filter or shorten the rows. Claude picker rows lack IDs. Use `track_session` with the ID and exact title to enable monitoring. An untracked Claude lookup needs `repo` or a default. Picker titles can collide. A recent PR or commit can suggest completion even when work continues. Verify important decisions in the provider UI.

`get_session` still accepts the original arguments. Optional `session_ids` returns a batch. `wait_ms` polls until the session finishes, needs input, or the timeout elapses, then returns a compact summary. `include_conversation` and `include_artifacts` add transcript or artifact data when the engine exposes it. Claude and Codex report those extras as unsupported instead of inventing a transcript.

`start_session` accepts optional `idempotency_key`. A retry with the same key returns the original session instead of launching another. `auto_create_pr` applies to Grok Build only.

Claude starts normally use an empty Git stub with the configured GitHub remote. Optional `working_dir` (alias `repo_dir`) selects an allowed checkout. Local OpenCode, pi and omp starts use the same allowed-checkout rule, or clone the repository when no checkout is passed. Setting `allow_local_upload: true` with that checkout permits automated trust and repository upload prompts. Review the entire checkout before enabling this. `environment_id` can select a Claude self-hosted environment. `permission_mode` optionally overrides the Claude permission mode for one session. If omitted, the connector uses `CLAUDE_PERMISSION_MODE`, which defaults to `auto`. Claude Code model defaults are unchanged. In auto mode, Claude Code runs actions after a background classifier checks them; this differs from bypassing permissions. `get_default_model` and `engine_status` show the configured Claude default. Codex sessions are unaffected. Both engines accept `base_sha` as context. New sessions use CLI model defaults until configured. Omitting effort on a default update preserves its previous value.

Tool responses include JSON as text and structured content. Failures set MCP `isError`. Unsupported controls include the UI link in `error.details.session_url`, for example

```json
{"ok":false,"error":{"code":"UNSUPPORTED","message":"Use the provider web UI.","retryable":false,"details":{"session_url":"<url>"}}}
```

## Codex sessions

Codex sessions run on the connector host, not in Codex Cloud. `start_session` with `engine: "codex"` clones `repo` (using `gh` when it is logged in, otherwise plain `git`) into `STATE_DIR/codex-sessions/`, checks out `branch` or `base_sha` when given, and starts `codex exec` there in the background. Legacy Codex Cloud stopped accepting new tasks from the CLI, and `codex exec --cloud` starts read-only threads whose model and effort cannot be confirmed, so neither is used. `environment_id` is ignored for Codex.

**Model and effort.** Pass `model` and `effort` on `start_session`, or save defaults with `set_default_model`. Effort accepts `low`, `medium`, `high`, `xhigh`, `max` and `ultra`. `ultra` is the highest Codex level (maximum reasoning with automatic task delegation) and is offered only on models that list it. Codex has no `pro` effort level. A model that does not support the requested effort is rejected with the list of efforts it supports. `get_default_model` and `engine_status` return `codex_models`, the models from the Codex model cache with the efforts each one supports, and `codex_efforts`.

The model is passed as `-m <model>` and the effort as `-c model_reasoning_effort="<effort>"`. `get_session` reports `confirmed_model` and `confirmed_effort` for each turn, read from the Codex session record, so you can check what actually ran.

**Control.**

- `send_message` continues the same thread with `codex exec resume`, using the session's model and effort. If a turn is still running, the follow-up is queued and starts automatically when that turn ends.
- `stop_session` ends the running turn and drops queued follow-ups. A later `send_message` resumes the thread.
- `set_session_model` changes the model and effort from the next turn.
- `get_session` returns status (`running`, `finished`, `stopped`, `error`, `archived`), the last reply, and with `include_conversation: true` the conversation. `include_diff: true` returns the diff against the starting commit, including new files.
- `archive_session` marks a stopped or finished session archived. Its checkout stays on disk.
- `list_sessions` shows local sessions under `codex.local_sessions`.
- Sessions run non-interactively with approvals off, inside a sandbox that can write only the checkout and its `.git`, with network access. The Codex process gets a minimal environment without the connector's secrets.

Changes stay in the local checkout. The session does not push or open pull requests; deliver the diff separately. Legacy Codex Cloud task IDs (`task_...`) can still be read with `get_session`, but follow-ups, stop and model changes return a clear unsupported result for them.


### Codex Cloud mode

Pass `codex_mode: "cloud"` on `start_session` with `engine: "codex"` to run the session on Codex Cloud instead. Without it, Codex stays local, so existing calls behave as before. Cloud mode needs Codex CLI 0.175.0 or newer (checked with 0.180.0) and `tmux`.

- **Start.** Runs `codex exec --cloud` with `-m <model>` and `--effort <effort>`. `environment_id` selects a saved Cloud environment with `--env`. The connector then opens `codex resume --cloud <thread>` in a detached tmux session. That terminal view is how later controls reach the thread.
- **Model.** `get_session` reports `observed_model` and `observed_effort` from the status line of that terminal view. `set_session_model` uses `/model` in the terminal view and saves the choice for this session only, so the account default in `~/.codex/config.toml` is not changed. The new model is saved on the thread when the next turn runs. `codex exec resume --cloud` refuses `-m` ("Cloud resume uses the thread's saved environment and model"), which is why the terminal view is used. A model change is refused while a turn is running.
- **Messages.** `send_message` types the message into the terminal view and presses Enter. When the thread is idle this starts a follow-up turn. When a turn is running, Enter steers that turn, and the reply reflects the new instruction. `codex exec resume --cloud` cannot do this: it fails with "remote thread already has an active turn".
- **Stop.** `stop_session` sends Esc in the terminal view, which interrupts the active cloud turn. If the turn was started by `codex exec --cloud` and the view is not showing it, the connector sends SIGINT to that process, which also interrupts the cloud turn. A later `send_message` continues the same thread.
- **Read.** `get_session` returns status (`running`, `finished`, `stopped`, `error`, `archived`), the observed model and effort, and with `include_conversation: true` the messages sent plus the terminal transcript. `list_sessions` shows cloud sessions under `codex.cloud_sessions`.
- **Not available.** `include_diff: true` returns `diff_status: "unsupported"`: Codex CLI 0.175.0 removed `codex apply`, `codex exec --cloud` has no diff option, and the cloud workspace is remote. `respond_approval` returns unsupported because "Cloud conversations use server-selected permissions." Threads started by `codex exec --cloud` were read-only in testing (`touch` failed with "Read-only file system"), so do not rely on cloud mode to produce file changes. `codex queue` cannot address cloud threads ("no rollout found").

## Ultracode workflows

Claude Code can run a task as a dynamic workflow: a script that fans work out to background subagents and returns a summary. That uses more tokens and time than a normal turn, and on a subscription it draws down usage limits faster. Leave these options off for routine work.

On Claude `start_session`, `ultracode: true` launches with `--effort ultracode` when the installed CLI accepts that value. Claude Code documents that this also sets effort to `xhigh`. If the CLI rejects the flag, the connector queues `/effort ultracode` as the first follow-up and says so in the response. `workflow: true` prefixes only that start prompt with `ultracode:`. `send_message` with `workflow: true` returns an error: ultracode workflows can't be started on a follow-up message, because follow-ups are queued with `claude -p` and the `ultracode` keyword does not start a workflow through `-p`. Start a new session with `workflow: true` or `ultracode: true` instead. `set_session_model` with `effort: "ultracode"` queues `/effort ultracode` through the same `-p --cloud` path. Local `claude -p "/effort ultracode"` does turn ultracode on, but a cloud follow-up only confirms delivery, so check `session_url` rather than treating the queue result as applied. `set_default_model` keeps a separate `ultracode` boolean, independent of effort and off by default. Passing `effort: "ultracode"` on the default turns that boolean on and leaves the stored effort unchanged. `send_slash_command` can queue a bundled or saved workflow such as `deep-research`. `get_session` with `workflows: true` only confirms that `/workflows` was queued. The official CLI does not return workflow progress text; open `session_url` to inspect runs. Codex and Grok Build return `not supported on this engine` for these options.

## Attachments

Pass up to ten entries with a start or Claude message. Each entry must use exactly one form.

```json
{
  "engine": "claude",
  "repo": "sample/project",
  "prompt": "Compare the screenshot with the specification",
  "attachments": [
    {"url":"https://example.org/demo.mp4"},
    {"path":"/srv/inputs/screenshot.png"},
    {"data_base64":"SGVsbG8=","filename":"spec.txt","mime_type":"text/plain"}
  ]
}
```

* **URLs** are included in the prompt. The server never downloads them. Use accessible HTTP(S) links without credentials. Provider network policies may prevent retrieval. URL targets are outside the byte budget.
* **Files, images and videos** require explicit `ATTACHMENT_MODE=git`. For the example set `ATTACHMENT_ALLOWED_DIRS=/srv/inputs` too. Local paths refer to the server host. The connector resolves real paths, rejects traversal, requires regular files and sanitizes names. Use standard padded base64. MIME types are descriptive and do not trigger conversion.
* Each batch uses a temporary repository, a new root commit and a random `connector-attachments/<uuid>` branch in the target repository. The connector checks the remote default ref and aborts if it cannot determine it. It pushes only the dedicated ref, without force. The prompt explains how to fetch and read the files without merging. The cloud sandbox needs Git access. For follow-ups the tracked repo takes precedence over `repo` and the default.
* The result includes one `attachments` entry per input, in order, with `method` and either `url` or `repo`, `branch`, `path` and `bytes`. Publication can succeed even if launch fails. Check error details and delete obsolete branches yourself. Branches share repository visibility and may trigger CI. Deletion cannot guarantee erasure from Git history, caches or clones.
* Claude's `--file` downloads existing provider file IDs at startup. It does not supply a local-file upload path. Codex's `--image` is a local `exec` feature absent from `cloud exec`. Neither engine is promised direct visual input. A video is a file the agent may inspect with available tools. The connector does not play, transcode or extract frames.
* HTTP request size and the stdio input buffer are capped at the base64 budget plus 256 KiB. Clients, proxies, Git hosts and provider sandboxes can impose smaller limits.

## Webhooks and state

Set `WEBHOOK_URL` to receive one JSON POST per event. Optional `WEBHOOK_SECRET` enables signing. Only started or explicitly tracked sessions are polled. Event types are `finished`, `yielded`, `question`, `approval` and `error`. Claude idle signals yield an inferred event. The CLI does not expose exact approval or question text.

```json
{
  "event_id":"<stable hex digest>",
  "engine":"codex",
  "session_id":"<task>",
  "event":"finished",
  "summary":"Task ready for review",
  "label":"bugfix",
  "session_url":"<provider URL>",
  "timestamp":"2026-01-01T00:00:00.000Z",
  "sent_at":"1767225600"
}
```

`label` is optional. `timestamp` records event creation. Each attempt sets `X-Connector-Timestamp` to the Unix seconds string in `sent_at`, and `X-Connector-Event-Id` and `Idempotency-Key` to `event_id`. Verify the **raw** request bytes before processing. An example for Node with lowercase request headers follows.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(rawBody, headers, secret) {
  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"));
  const actual = Buffer.from(headers["x-connector-signature"] || "");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw Error("Bad signature");
  const event = JSON.parse(rawBody.toString("utf8"));
  if (event.sent_at !== headers["x-connector-timestamp"] ||
      !/^\d+$/.test(event.sent_at) || Math.abs(Date.now() / 1000 - Number(event.sent_at)) > 300) {
    throw Error("Expired timestamp");
  }
  return event;
}
```

Persist the event ID atomically with your handling and return 2xx for accepted or already processed events. Failed requests, including non-2xx responses, retry with exponential backoff and jitter, starting around half a second and leveling off around five minutes. Redirects are rejected. The connector stores pending deliveries and delivered keys across restarts. A lost acknowledgement or a crash between remote acceptance and local persistence can repeat a request. Receiver deduplication is essential.

Use **one running process per state directory**. Use HTTP for multiple simultaneous clients sharing state. Session records, pending events and receipts live in `state.json`, model defaults in `model-defaults.json`. Writes use fsynced temporary files, atomic replacement and a `.bak` mirror. A corrupt primary recovers from the mirror. If both are corrupt, restore from a trusted backup. Delivered keys accumulate. Stop the service before maintenance. SIGINT and SIGTERM stop polling and close transports.

## Security and troubleshooting

- Non-loopback HTTP requires a token. Generate a strong random value, protect the token file and use HTTPS outside the host. Even loopback clients share the server's privileges. Keep credentials out of source control and use a dedicated, least-privileged account. A bearer token grants access to all tools and the account's accessible repositories. This is a single-trust-domain service.
- Treat prompts, URLs, diffs, tool results, state backups and webhook data as sensitive. Command arguments may be visible to other local processes. Keep file roots narrow, separate from secrets and writable only by trusted users. Do not allow untrusted callers to choose a checkout or upload files to arbitrary repositories.
- For missing executables, verify PATH in the MCP host, configure absolute binary paths and run `engine_status`. An available CLI can still need login or cloud entitlement. For missing Claude signals check `gh auth status`, title matching, PTY support and the provider UI. If Grok Build calls fail, check `CURSOR_API_KEY`, repository access and rate limits. `AUTH_FAILED`, `RATE_LIMITED` and `REPO_INACCESSIBLE` name the next step.
- For HTTP 401 check token precedence and the bearer header. For 403 check the loopback Host and Origin or use an authenticated proxy. For 413 reduce the batch size. If a Git upload fails, check credentials, identity, branch rules and that the remote has a default branch.
- Read-only CLI probes retry transient failures up to twice. Starts, messages and pushes are never blindly retried. Allow several minutes for client timeouts. After a timeout or lost response, inspect the dashboard and `list_sessions` before resubmitting.
- To run checks without starting cloud tasks see [CONTRIBUTING.md](CONTRIBUTING.md). See [LICENSE](LICENSE) and [NOTICE](NOTICE) for licensing.
