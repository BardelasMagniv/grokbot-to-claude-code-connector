export type CloudEngine = "claude" | "codex" | "grok";
export type LocalEngine = "opencode" | "pi" | "omp";
export type Engine = CloudEngine | LocalEngine;
export type WebhookEventType =
  | "question"
  | "approval"
  | "finished"
  | "yielded"
  | "error";

export interface TrackedSession {
  id: string;
  engine: Engine;
  repo: string;
  branch?: string;
  base_sha?: string;
  label?: string;
  session_url: string;
  title?: string;
  last_seen_status: string;
  last_event_sent?: WebhookEventType;
  last_event_key?: string;
  created_at: string;
  updated_at: string;
  notes?: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
  runtime?: "local" | "cloud";
  ultracode?: boolean;
  model_change_status?: "launch_requested" | "queued";
  model_updated_at?: string;
  working_dir?: string;
  session_dir?: string;
  server_url?: string;
  server_password?: string;
  agent?: string;
  provider?: string;
}

export interface EngineCapabilityMatrix {
  engine: Engine;
  runs_in_cloud: boolean;
  capabilities: {
    start: { status: "SUPPORTED" | "PARTIAL" | "UNSUPPORTED"; detail: string };
    list: { status: "SUPPORTED" | "PARTIAL" | "UNSUPPORTED"; detail: string };
    status: { status: "SUPPORTED" | "PARTIAL" | "UNSUPPORTED"; detail: string };
    read_output: { status: "SUPPORTED" | "PARTIAL" | "UNSUPPORTED"; detail: string };
    steer_chat: { status: "SUPPORTED" | "PARTIAL" | "UNSUPPORTED"; detail: string };
    slash_commands: { status: "SUPPORTED" | "PARTIAL" | "UNSUPPORTED"; detail: string };
    approvals: { status: "SUPPORTED" | "PARTIAL" | "UNSUPPORTED"; detail: string };
    stop: { status: "SUPPORTED" | "PARTIAL" | "UNSUPPORTED"; detail: string };
    diff_pr: { status: "SUPPORTED" | "PARTIAL" | "UNSUPPORTED"; detail: string };
    quota: { status: "SUPPORTED" | "PARTIAL" | "UNSUPPORTED"; detail: string };
  };
}

export const CAPABILITY_MATRICES: Record<Engine, EngineCapabilityMatrix> = {
  claude: {
    engine: "claude",
    runs_in_cloud: true,
    capabilities: {
      start: {
        status: "SUPPORTED",
        detail: "claude --cloud <prompt> (with --model, --effort, --permission-mode, --environment, --name) from a git repo pointing at GitHub. Optional ultracode uses --effort ultracode when the CLI accepts it.",
      },
      list: {
        status: "PARTIAL",
        detail: "Combines state.json with official claude --teleport picker listing (titles, relative age, origin) and read-only GitHub PR/commit correlation",
      },
      status: {
        status: "PARTIAL",
        detail: "Live status via claude --teleport activity age + GitHub PR/commit correlation (idle beyond threshold with no PR inferred as stopped/waiting for approval or question; exact prompt text requires claude.ai/code URL)",
      },
      read_output: {
        status: "UNSUPPORTED",
        detail: "Official claude CLI cannot fetch cloud session messages/transcript without local --teleport (disallowed: cloud-only)",
      },
      steer_chat: {
        status: "SUPPORTED",
        detail: "claude -p <message> --cloud <session_id> --output-format json queues follow-up messages into running cloud sessions",
      },
      slash_commands: {
        status: "PARTIAL",
        detail: "Queued via claude -p '/<cmd> <args>' --cloud <session_id>; cloud-supported slash commands and bundled or saved workflows such as /deep-research work, local TUI-only commands do not",
      },
      approvals: {
        status: "UNSUPPORTED",
        detail: "No official CLI command to approve/deny pending cloud permission prompts; handle via claude.ai/code URL",
      },
      stop: {
        status: "UNSUPPORTED",
        detail: "No official CLI command to stop/cancel/archive a cloud session; use claude.ai/code UI",
      },
      diff_pr: {
        status: "PARTIAL",
        detail: "GitHub PR correlation only. No direct cloud diff.",
      },
      quota: {
        status: "PARTIAL",
        detail: "claude auth status reports subscriptionType and planTier (e.g. max / max_5x), but not remaining rate-limit quota",
      },
    },
  },
  codex: {
    engine: "codex",
    runs_in_cloud: true,
    capabilities: {
      start: {
        status: "SUPPORTED",
        detail: "codex cloud exec --env <ENV_ID> [--branch <branch>] [--attempts <N>] [-c model=...] <prompt>",
      },
      list: {
        status: "SUPPORTED",
        detail: "codex cloud list --json [--env <ENV_ID>] [--limit <N>] [--cursor <cursor>]",
      },
      status: {
        status: "SUPPORTED",
        detail: "codex cloud status <TASK_ID> combined with codex cloud list --json metadata",
      },
      read_output: {
        status: "PARTIAL",
        detail: "Status summary and unified diff (codex cloud diff) are available; full conversational messages require chatgpt.com/codex/tasks/<id>",
      },
      steer_chat: {
        status: "UNSUPPORTED",
        detail: "codex cloud CLI has no follow-up/steer subcommand for cloud tasks",
      },
      slash_commands: {
        status: "UNSUPPORTED",
        detail: "codex cloud CLI has no slash command support for cloud tasks",
      },
      approvals: {
        status: "UNSUPPORTED",
        detail: "codex cloud tasks run autonomously in cloud sandboxes with no CLI permission approval endpoint",
      },
      stop: {
        status: "UNSUPPORTED",
        detail: "codex cloud CLI has no stop/cancel/delete subcommand",
      },
      diff_pr: {
        status: "PARTIAL",
        detail: "Unified diff supported via codex cloud diff <TASK_ID> [--attempt <N>]; PR creation/link requires ChatGPT Codex web UI",
      },
      quota: {
        status: "UNSUPPORTED",
        detail: "codex login status confirms auth state only; no CLI quota/usage endpoint",
      },
    },
  },
  grok: {
    engine: "grok",
    runs_in_cloud: true,
    capabilities: {
      start: {
        status: "SUPPORTED",
        detail: "POST /v1/agents with repository, starting ref, model, prompt, optional images and autoCreatePR. Requires CURSOR_API_KEY.",
      },
      list: {
        status: "SUPPORTED",
        detail: "GET /v1/agents with limit and cursor. List rows are identity fields; get_session loads the full record.",
      },
      status: {
        status: "SUPPORTED",
        detail: "GET /v1/agents/{id} plus GET /v1/agents/{id}/runs/{latestRunId}. Run status is mapped onto the connector vocabulary.",
      },
      read_output: {
        status: "SUPPORTED",
        detail: "Last N conversation messages via GET /v0/agents/{id}/conversation, with run result text as fallback. Artifacts via GET /v1/agents/{id}/artifacts.",
      },
      steer_chat: {
        status: "SUPPORTED",
        detail: "POST /v1/agents/{id}/runs. If a run is active, the connector retries once with delivery steer.",
      },
      slash_commands: {
        status: "UNSUPPORTED",
        detail: "The Cloud Agents API has no slash-command endpoint. Send a follow-up message instead.",
      },
      approvals: {
        status: "UNSUPPORTED",
        detail: "Cloud agents run without a connector approval endpoint. Open the session URL to inspect the run.",
      },
      stop: {
        status: "SUPPORTED",
        detail: "POST /v1/agents/{id}/runs/{runId}/cancel stops the active run. Archive or delete separately.",
      },
      diff_pr: {
        status: "PARTIAL",
        detail: "PR URL and branch come from the latest run git snapshot. Unified diffs are not exposed by the API.",
      },
      quota: {
        status: "PARTIAL",
        detail: "GET /v1/me reports API key identity. GET /v1/agents/{id}/usage reports token counts. Remaining plan quota is not exposed.",
      },
    },
  },
  opencode: {
    engine: "opencode",
    runs_in_cloud: false,
    capabilities: {
      start: {
        status: "SUPPORTED",
        detail: "Starts opencode serve in an isolated clone or worktree, creates a session, and sends the prompt with optional model, variant and agent.",
      },
      list: {
        status: "SUPPORTED",
        detail: "Lists sessions tracked by this connector. OpenCode's own session list is local to the serve process.",
      },
      status: {
        status: "SUPPORTED",
        detail: "GET /session/{id} plus GET /session/status from the session's headless server.",
      },
      read_output: {
        status: "SUPPORTED",
        detail: "GET /session/{id}/message returns the conversation. Diffs come from GET /session/{id}/diff or git diff in the workspace.",
      },
      steer_chat: {
        status: "SUPPORTED",
        detail: "POST /session/{id}/prompt_async sends a follow-up into the same session, including while a turn is running.",
      },
      slash_commands: {
        status: "SUPPORTED",
        detail: "POST /session/{id}/command runs an OpenCode slash command.",
      },
      approvals: {
        status: "PARTIAL",
        detail: "respond_approval needs permission_id. OPENCODE_AUTO=true tries to approve pending requests automatically.",
      },
      stop: {
        status: "SUPPORTED",
        detail: "POST /session/{id}/abort, with POST /api/session/{id}/interrupt as fallback.",
      },
      diff_pr: {
        status: "SUPPORTED",
        detail: "Session diff from the OpenCode server, falling back to git diff in the isolated workspace. No pull request is opened.",
      },
      quota: {
        status: "UNSUPPORTED",
        detail: "OpenCode providers list reports configured credentials only. Remaining quota is not exposed.",
      },
    },
  },
  pi: {
    engine: "pi",
    runs_in_cloud: false,
    capabilities: {
      start: {
        status: "SUPPORTED",
        detail: "Starts pi --mode rpc in an isolated clone or worktree with optional --model, --provider and --thinking.",
      },
      list: {
        status: "SUPPORTED",
        detail: "Lists sessions tracked by this connector.",
      },
      status: {
        status: "SUPPORTED",
        detail: "RPC get_state reports isStreaming, model and thinking level.",
      },
      read_output: {
        status: "SUPPORTED",
        detail: "RPC get_messages returns the conversation. Diffs come from git diff in the workspace.",
      },
      steer_chat: {
        status: "SUPPORTED",
        detail: "RPC steer while a turn is running, otherwise prompt.",
      },
      slash_commands: {
        status: "PARTIAL",
        detail: "Slash text is sent as a prompt. Built-in TUI commands are not executed.",
      },
      approvals: {
        status: "UNSUPPORTED",
        detail: "Pi has no permission approval protocol. The connector starts RPC with --approve for project trust.",
      },
      stop: {
        status: "SUPPORTED",
        detail: "RPC abort stops the current turn.",
      },
      diff_pr: {
        status: "SUPPORTED",
        detail: "git diff of the isolated workspace. No pull request is opened.",
      },
      quota: {
        status: "UNSUPPORTED",
        detail: "pi auth check reports credential readiness only.",
      },
    },
  },
  omp: {
    engine: "omp",
    runs_in_cloud: false,
    capabilities: {
      start: {
        status: "SUPPORTED",
        detail: "Starts omp --mode rpc --no-ui in an isolated clone or worktree. OMP_BIN selects the binary.",
      },
      list: {
        status: "SUPPORTED",
        detail: "Lists sessions tracked by this connector.",
      },
      status: {
        status: "SUPPORTED",
        detail: "RPC get_state after the ready frame.",
      },
      read_output: {
        status: "SUPPORTED",
        detail: "RPC get_messages and git diff of the workspace.",
      },
      steer_chat: {
        status: "SUPPORTED",
        detail: "RPC steer while a turn is running, otherwise prompt.",
      },
      slash_commands: {
        status: "PARTIAL",
        detail: "Slash text is sent as a prompt.",
      },
      approvals: {
        status: "UNSUPPORTED",
        detail: "Connector-started omp sessions use --auto-approve.",
      },
      stop: {
        status: "SUPPORTED",
        detail: "RPC abort stops the current turn.",
      },
      diff_pr: {
        status: "SUPPORTED",
        detail: "git diff of the isolated workspace. No pull request is opened.",
      },
      quota: {
        status: "UNSUPPORTED",
        detail: "omp --list-models reports available models only.",
      },
    },
  },
};
