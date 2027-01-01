import { cliError, runCli } from "./cli.ts";
import { prepareAttachments, type Attachments } from "./attachments.ts";
import { ConnectorError } from "./errors.ts";
import { claudePermissionMode, claudePermissionModeSchema, allowedPath, attachmentMode, maxBytes, checkoutDirs, claudeBin as CLAUDE_BIN, codexBin as CODEX_BIN, opencodeAgent, policy, repository, stateDir } from "./config.ts";
import { findClaudeCloudUrl, runClaudeCloudPty } from "./claude-pty.ts";
import { ClaudeStatusMonitor, normalizeTitle } from "./claude-status.ts";
import fs from "node:fs";
import path from "node:path";
import type { StateStore } from "./state.ts";
import {
  CAPABILITY_MATRICES,
  type CloudEngine,
  type Engine,
  type TrackedSession,
} from "./types.ts";
import {
  archiveLocalSession, getLocalSession, isLocalEngine, listLocalSessions, localEngineStatus,
  respondLocalApproval, sendLocalMessage, sendLocalSlash, setLocalSessionModel, startLocalSession,
  stopLocalSession,
} from "./local.ts";
import type { WebhookNotifier } from "./webhook.ts";
import {
  archiveLocalCodex,
  codexModelCatalog,
  findLocalMeta,
  getLocalCodex,
  isLocalCodexId,
  listLocalCodex,
  sendLocalCodex,
  setLocalCodexModel,
  startLocalCodex,
  stopLocalCodex,
  validateCodexChoice,
} from "./codex-local.ts";
import {
  archiveCloudCodex,
  cloudApprovalUnsupported,
  getCloudCodex,
  isCloudCodexId,
  listCloudCodex,
  sendCloudCodex,
  setCloudCodexModel,
  startCloudCodex,
  stopCloudCodex,
} from "./codex-cloud.ts";
import { CODEX_MODEL_NOTE, knownModels, validateModel, type Effort, type EffortInput } from "./models.ts";
import {
  extractGrokSessionId,
  grokAgentIdFromKey,
  grokEnabled,
  grokRequest,
  grokSessionUrl,
  grokTerminal,
  mapGrokStatus,
  requireGrok,
  type GrokAgent,
  type GrokConversationMessage,
  type GrokImage,
  type GrokRun,
} from "./grok.ts";
import { setTimeout as sleep } from "node:timers/promises";

export function claudeSessionUrl(sessionId: string): string {
  if (sessionId.startsWith("http://") || sessionId.startsWith("https://")) {
    return sessionId;
  }
  return "https://claude.ai/code/" + sessionId;
}

export function codexTaskUrl(taskId: string): string {
  if (taskId.startsWith("http://") || taskId.startsWith("https://")) {
    return taskId;
  }
  return "https://chatgpt.com/codex/tasks/" + taskId;
}

export function extractClaudeSessionId(raw: string): string | null {
  const m = raw.match(/\b((?:session|cse)_[A-Za-z0-9_-]{8,})\b/);
  return m ? m[1] : null;
}

export function extractCodexTaskId(raw: string): string | null {
  const m = raw.match(/\b(task_[A-Za-z0-9_-]{8,})\b/);
  return m ? m[1] : null;
}

function sessionUrlFor(engine: Engine, id: string): string {
  switch (engine) {
    case "claude": return claudeSessionUrl(id);
    case "codex": return codexTaskUrl(id);
    case "grok": return grokSessionUrl(id);
    case "opencode":
    case "pi":
    case "omp":
      return "local://" + engine + "/" + id;
    default: {
      const exhaustive: never = engine;
      return exhaustive;
    }
  }
}

function unsupportedOnEngine(engine: Engine, option: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: false,
    supported: false,
    engine,
    reason: option + " is not supported on this engine.",
    ...extra,
  };
}

function withWorkflowKeyword(text: string, workflow?: boolean): string {
  if (workflow !== true) return text;
  return /^ultracode\b/i.test(text.trimStart()) ? text : "ultracode: " + text;
}

function compactLine(row: Record<string, unknown>): string {
  return [row.engine, row.session_id || row.id, row.status || row.live_status || row.last_seen_status,
    row.label, row.title || row.name, row.pr_url, row.session_url || row.url]
    .filter(value => value !== undefined && value !== null && value !== "")
    .join(" | ");
}

function imageAttachments(items: Attachments): GrokImage[] {
  const images: GrokImage[] = [];
  for (const item of items ?? []) {
    if (images.length >= 5) break;
    if ("url" in item && /\.(png|jpe?g|gif|webp)(?:$|\?)/i.test(item.url)) images.push({ url: item.url });
    else if ("data_base64" in item && /^image\/(png|jpeg|gif|webp)$/.test(item.mime_type)) {
      images.push({ data: item.data_base64, mimeType: item.mime_type });
    }
  }
  return images;
}

async function ensureGitStubForRepo(repo: string): Promise<string> {
  const stubDir = path.join(stateDir, "git-stubs", repo);
  const remoteUrl = "https://github.com/" + repo + ".git";
  fs.mkdirSync(stubDir, { recursive: true, mode: 0o700 });
  for (const args of [["init", "-q", "-b", "main"], ["config", "remote.origin.url", remoteUrl]]) {
    const result = await runCli("git", args, { cwd: stubDir });
    if (result.exitCode) throw cliError("Git stub creation", result);
  }
  return stubDir;
}

export interface CodexCloudTask {
  id: string;
  url: string;
  title: string;
  status: string;
  updated_at: string;
  environment_id: string | null;
  environment_label: string | null;
  summary?: {
    files_changed: number;
    lines_added: number;
    lines_removed: number;
  };
  is_review?: boolean;
  attempt_total?: number;
}

export class Engines {
  private readonly store: StateStore;
  private readonly webhook: WebhookNotifier;
  private launching = false;
  private readonly modelChanges = new Map<string, Promise<unknown>>();
  readonly claudeStatus = new ClaudeStatusMonitor();

  constructor(store: StateStore, webhook: WebhookNotifier) {
    this.store = store;
    this.webhook = webhook;
  }

  async getEngineStatus(): Promise<Record<string, unknown>> {
    const [claudeVer, claudeAuth, codexVer, codexAuth, grok, local] = await Promise.all([
      runCli(CLAUDE_BIN, ["--version"], { timeoutMs: 10_000, readOnly: true }),
      runCli(CLAUDE_BIN, ["auth", "status"], { timeoutMs: 15_000, readOnly: true }),
      runCli(CODEX_BIN, ["--version"], { timeoutMs: 10_000, readOnly: true }),
      runCli(CODEX_BIN, ["login", "status"], { timeoutMs: 15_000, readOnly: true }),
      this.grokEngineStatus(),
      localEngineStatus(),
    ]);

    let claudeAuthParsed: Record<string, unknown> = { loggedIn: false };
    try {
      const raw = JSON.parse(claudeAuth.stdout) as Record<string, unknown>;
      claudeAuthParsed = {
        loggedIn: Boolean(raw.loggedIn),
        authMethod: raw.authMethod ?? null,
        apiProvider: raw.apiProvider ?? null,
        subscriptionType: raw.subscriptionType ?? null,
        planTier: raw.planTier ?? null,
        loginExpiresAt: raw.loginExpiresAt ?? null,
      };
    } catch {
      claudeAuthParsed = {
        loggedIn: false,
        error: "Unable to parse claude auth status",
      };
    }

    const codexLoggedIn =
      codexAuth.exitCode === 0 && /logged in/i.test(codexAuth.stdout + codexAuth.stderr);

    return {
      policy,
      attachments: { mode: attachmentMode, max_bytes: maxBytes, max_count: 10 },
      engines: {
        claude: {
          version: claudeVer.stdout.trim() || "unknown",
          auth: claudeAuthParsed,
          quota_note:
            "Claude CLI reports planTier/subscriptionType only; remaining rate-limit percentage is not exposed via CLI.",
          capabilities: CAPABILITY_MATRICES.claude,
        },
        codex: {
          version: codexVer.stdout.trim() || "unknown",
          auth: {
            loggedIn: codexLoggedIn,
          },
          quota_note: "Codex CLI does not expose remaining quota via CLI.",
          capabilities: CAPABILITY_MATRICES.codex,
          runtime: "local codex exec in an isolated clone (model and effort applied and confirmed)",
        },
        grok,
        ...local,
      },
      default_models: this.effectiveDefaults(),
      webhook: this.webhook.getStatus(),
      tracked_sessions_count: this.store.listSessions().length,
      last_poll_at: this.store.getLastPollAt() ?? null,
    };
  }

  async listCodexCloudTasks(options?: {
    env_id?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ tasks: CodexCloudTask[]; cursor: string | null; error?: ConnectorError }> {
    const args = ["cloud", "list", "--json"];
    if (options?.env_id) args.push("--env", options.env_id);
    if (options?.limit) args.push("--limit", String(Math.min(20, Math.max(1, options.limit))));
    if (options?.cursor) args.push("--cursor", options.cursor);

    const res = await runCli(CODEX_BIN, args, { readOnly: true, timeoutMs: 30_000 });
    if (res.exitCode !== 0) {
      return {
        tasks: [],
        cursor: null,
        error: cliError("codex cloud list", res, true),
      };
    }
    try {
      const parsed = JSON.parse(res.stdout) as { tasks?: CodexCloudTask[]; cursor?: string | null };
      if (!Array.isArray(parsed.tasks)) throw new Error();
      return {
        tasks: parsed.tasks,
        cursor: parsed.cursor ?? null,
      };
    } catch {
      return {
        tasks: [],
        cursor: null,
        error: new ConnectorError("CLI_OUTPUT", "Invalid codex cloud list response."),
      };
    }
  }

  async listSessions(input: {
    engine?: "all" | Engine;
    env_id?: string;
    limit?: number;
    cursor?: string;
    label?: string;
    status?: string;
    compact?: boolean;
  }): Promise<Record<string, unknown>> {
    const target = input.engine ?? "all";
    const result: Record<string, unknown> = { engine_filter: target };

    if (target === "all" || target === "claude") {
      const trackedList = this.store.listSessions("claude");
      const teleport = await this.claudeStatus.probeTeleport();
      const sessions = await Promise.all(trackedList.map(async s => {
        const gh = await this.claudeStatus.probeGitHub(s.repo);
        return { ...s, github_error: gh.error, live: this.claudeStatus.evaluateSession(s, teleport, gh) };
      }));
      const trackedTitleSet = new Set(
        trackedList.map((s) => normalizeTitle(s.title || "")).filter(Boolean),
      );
      result.claude = {
        source: "claude_teleport_cli+github_api+local_state_registry",
        note: "Combines local state.json with official 'claude --teleport' live listing and read-only GitHub PR/commit correlation. Exact permission-prompt or question text is not exposed by the CLI.",
        teleport_error: teleport.error ?? null,
        sessions,
        discovered_cloud_sessions: teleport.sessions
          .filter((t) => t.origin === "cloud")
          .map((t) => ({
            ...t,
            tracked: trackedTitleSet.has(normalizeTitle(t.title)),
          })),
      };
    }

    if (target === "all" || target === "codex") {
      const live = await this.listCodexCloudTasks({
        env_id: input.env_id,
        limit: input.limit ?? 20,
        cursor: input.cursor,
      });
      if (live.error && target === "codex") throw live.error;
      const trackedById = new Map(this.store.listSessions("codex").map((s) => [s.id, s]));
      result.codex = {
        source: "local_codex_exec_sessions+codex_cloud_sessions+legacy_codex_cloud_cli_live",
        local_sessions: await listLocalCodex(),
        cloud_sessions: await listCloudCodex(),
        error: live.error?.message ?? null,
        cursor: live.cursor,
        sessions: live.tasks.map((t) => {
          const tracked = trackedById.get(t.id);
          return {
            ...t,
            tracked: Boolean(tracked),
            label: tracked?.label ?? null,
            last_event_sent: tracked?.last_event_sent ?? null,
          };
        }),
      };
    }

    if (target === "grok" || (target === "all" && grokEnabled())) {
      try {
        result.grok = await this.listGrokSessions(input);
      } catch (error) {
        if (target === "grok") throw error;
        const cause = error instanceof ConnectorError ? error : new ConnectorError("PROVIDER_FAILED", "Grok Build list failed.");
        result.grok = { enabled: grokEnabled(), source: "grok_build_api", error: cause.message, sessions: [] };
      }
    } else if (target === "all") {
      result.grok = {
        enabled: false,
        source: "disabled",
        note: "Grok Build is disabled until CURSOR_API_KEY is set.",
        sessions: [],
      };
    }

    for (const engine of ["opencode", "pi", "omp"] as const) {
      if (target === "all" || target === engine) result[engine] = listLocalSessions(this.store, engine);
    }

    return this.filterListedSessions(result, input);
  }

  async getSession(input: {
    engine: Engine;
    session_id?: string;
    session_ids?: string[];
    repo?: string;
    include_diff?: boolean;
    attempt?: number;
    include_conversation?: boolean;
    conversation_limit?: number;
    include_artifacts?: boolean;
    artifact_path?: string;
    wait_ms?: number;
    workflows?: boolean;
  }): Promise<Record<string, unknown>> {
    if (input.workflows === true && input.engine !== "claude") {
      return unsupportedOnEngine(input.engine, "workflows", {
        session_id: input.session_id ?? input.session_ids?.[0],
        session_url: input.session_id ? sessionUrlFor(input.engine, input.session_id) : undefined,
      });
    }
    if (input.session_ids?.length) {
      if (input.workflows === true) {
        throw new ConnectorError("INVALID_ARGUMENT", "workflows applies to one session_id.");
      }
      const sessions = [];
      for (const session_id of input.session_ids) {
        sessions.push(await this.getSession({ ...input, session_id, session_ids: undefined, wait_ms: undefined }));
      }
      return { engine: input.engine, sessions, count: sessions.length };
    }
    if (!input.session_id) throw new ConnectorError("INVALID_ARGUMENT", "Pass session_id or session_ids.");
    if (input.wait_ms && input.wait_ms > 0) {
      const waited = await this.waitForSession({ ...input, session_id: input.session_id });
      if (input.workflows === true) waited.workflows = await this.queueClaudeWorkflows(input.session_id);
      return waited;
    }

    const tracked = this.store.getSession(input.session_id);

    if (input.engine === "grok") return this.getGrokSession(input as typeof input & { session_id: string });
    if (isLocalEngine(input.engine)) {
      return getLocalSession(this.store, { ...input, engine: input.engine, session_id: input.session_id });
    }

    if (input.engine === "claude") {
      const id = extractClaudeSessionId(input.session_id) ?? input.session_id;
      const repo = repository(tracked?.repo || input.repo);
      const [teleport, gh] = await Promise.all([
        this.claudeStatus.probeTeleport(),
        this.claudeStatus.probeGitHub(repo),
      ]);
      const subject: TrackedSession = tracked ?? {
        id,
        engine: "claude",
        repo,
        session_url: claudeSessionUrl(id),
        last_seen_status: "unknown",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      const evaluated = this.claudeStatus.evaluateSession(subject, teleport, gh);
      return {
        engine: "claude",
        session_id: id,
        session_url: subject.session_url,
        runs_in_cloud: true,
        live_status_supported: !teleport.error || !gh.error,
        teleport_error: teleport.error,
        github_error: gh.error,
        live_status: evaluated.status,
        inferred: evaluated.inferred,
        status_source: evaluated.status_source,
        waiting_on: evaluated.waiting_on,
        idle_minutes: evaluated.idle_minutes,
        teleport_updated_text: evaluated.teleport_updated_text,
        prs: evaluated.prs,
        commits: evaluated.commits,
        checked_at: evaluated.checked_at,
        note: "Live status derived from official 'claude --teleport' activity age + read-only GitHub PR/commit correlation. Official CLI does not expose live permission-prompt or question text; open session_url to inspect/answer.",
        tracked: tracked ?? null,
        status: evaluated.status,
        pr_url: evaluated.prs[0]?.url ?? null,
        branch: tracked?.branch ?? evaluated.prs[0]?.head ?? null,
        last_activity: evaluated.teleport_updated_text,
        last_message: null,
        waiting_on_input: evaluated.status === "idle_needs_attention_inferred",
        conversation: input.include_conversation ? {
          supported: false,
          messages: [],
          note: "Official claude CLI cannot fetch cloud session messages. Open session_url.",
        } : undefined,
        artifacts: input.include_artifacts ? {
          supported: false,
          items: [],
          note: "Claude Code cloud artifacts are not exposed by the official CLI.",
        } : undefined,
        workflows: input.workflows === true ? await this.queueClaudeWorkflows(id) : undefined,
      };
    }

    if (isCloudCodexId(input.session_id)) {
      return getCloudCodex(input.session_id, {
        include_diff: input.include_diff,
        include_conversation: input.include_conversation,
        conversation_limit: input.conversation_limit,
      });
    }
    if (isLocalCodexId(input.session_id)) {
      return getLocalCodex(input.session_id, {
        include_diff: input.include_diff,
        include_conversation: input.include_conversation,
        conversation_limit: input.conversation_limit,
      });
    }
    const statusRes = await runCli(CODEX_BIN, ["cloud", "status", input.session_id], {
      readOnly: true, timeoutMs: 30_000,
    });
    if (statusRes.exitCode) throw cliError("codex cloud status", statusRes, true);
    const listRes = await this.listCodexCloudTasks({ limit: 20 });
    const liveTask = listRes.tasks.find((t) => t.id === input.session_id) ?? null;

    let diffText: string | null = null;
    if (input.include_diff) {
      const diffArgs = ["cloud", "diff", input.session_id];
      if (input.attempt) diffArgs.push("--attempt", String(input.attempt));
      const diffRes = await runCli(CODEX_BIN, diffArgs, { readOnly: true, timeoutMs: 30_000 });
      if (diffRes.exitCode === 0) {
        diffText = diffRes.stdout.slice(0, 60_000);
      } else {
        throw cliError("codex cloud diff", diffRes, true);
      }
    }

    return {
      engine: "codex",
      session_id: input.session_id,
      session_url: liveTask?.url ?? tracked?.session_url ?? codexTaskUrl(input.session_id),
      runs_in_cloud: true,
      status: liveTask?.status ?? (statusRes.exitCode === 0 ? "see_status_text" : "unknown"),
      status_text: statusRes.stdout.trim() || statusRes.stderr.trim(),
      live_task: liveTask,
      tracked: tracked ?? null,
      diff: diffText,
      diff_error: null,
      pr_note: "Codex Cloud CLI does not expose PR URLs directly; check session_url in ChatGPT Codex web UI.",
      pr_url: null,
      branch: tracked?.branch ?? null,
      last_activity: liveTask?.updated_at ?? tracked?.updated_at ?? null,
      last_message: statusRes.stdout.trim() || null,
      waiting_on_input: /question|input|approval|permission/i.test(String(liveTask?.status ?? "")),
      conversation: input.include_conversation ? {
        supported: false,
        messages: [],
        note: "Codex Cloud CLI does not expose the full conversation. Open session_url.",
      } : undefined,
      artifacts: input.include_artifacts ? {
        supported: false,
        items: [],
        note: "Codex Cloud artifacts are not exposed by the CLI. Use include_diff for the unified diff.",
      } : undefined,
    };
  }

  async startSession(input: {
    engine: Engine;
    prompt: string;
    attachments?: Attachments;
    repo?: string;
    branch?: string;
    base_sha?: string;
    model?: string;
    effort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
    permission_mode?: string;
    environment_id?: string;
    name?: string;
    attempts?: number;
    label?: string;
    repo_dir?: string;
    working_dir?: string;
    allow_local_upload?: boolean;
    auto_create_pr?: boolean;
    idempotency_key?: string;
    ultracode?: boolean;
    workflow?: boolean;
    agent?: string;
    provider?: string;
    codex_mode?: "local" | "cloud";
  }): Promise<Record<string, unknown>> {
    if (input.idempotency_key) {
      const prior = this.store.getStart(input.idempotency_key);
      if (prior) {
        if (prior.engine !== input.engine) {
          throw new ConnectorError("CONFLICT", "That idempotency_key was already used with a different engine.");
        }
        const tracked = this.store.getSession(prior.session_id);
        return {
          ok: true, engine: input.engine, runs_in_cloud: !isLocalEngine(input.engine), session_id: prior.session_id,
          session_url: tracked?.session_url ?? (isLocalEngine(input.engine)
            ? "local://" + input.engine + "/" + prior.session_id
            : sessionUrlFor(input.engine, prior.session_id)),
          tracked: tracked ?? null, idempotent_replay: true,
        };
      }
    }
    const repo = repository(input.repo);
    if (input.engine !== "claude" && (input.ultracode === true || input.workflow === true)) {
      return unsupportedOnEngine(input.engine, "Ultracode workflows");
    }
    if (isLocalEngine(input.engine)) {
      const defaults = this.store.modelDefaults.get()[input.engine];
      const started = await startLocalSession(this.store, {
        ...input, engine: input.engine, repo,
        model: input.model || defaults.model || undefined,
        effort: input.effort || defaults.effort || undefined,
        agent: input.agent || (input.engine === "opencode" ? opencodeAgent : undefined),
      });
      if (input.idempotency_key) this.store.rememberStart(input.idempotency_key, input.engine, String(started.session_id));
      return started;
    }
    if (input.engine === "grok") return this.startGrokSession(input, repo);
    if (input.engine === "codex") {
      const codexDefaults = this.store.modelDefaults.get().codex;
      const codexModel = input.model || codexDefaults.model || undefined;
      const codexEffort = input.effort || codexDefaults.effort || undefined;
      const problem = validateCodexChoice(codexModel, codexEffort);
      if (problem) return { ok: false, engine: "codex", error: problem };
      if (input.codex_mode === "cloud") {
        const cloud = await startCloudCodex({ prompt: input.prompt, model: codexModel, effort: codexEffort, environment_id: input.environment_id, name: input.name });
        if (cloud.ok !== true || typeof cloud.session_id !== "string") return cloud;
        const nowCloud = new Date().toISOString();
        const trackedCloud = this.store.upsertSession({
          id: cloud.session_id, engine: "codex", runtime: "cloud", repo,
          model: codexModel, effort: codexEffort, label: input.label,
          session_url: String(cloud.session_url),
          title: input.name || input.prompt.slice(0, 120),
          last_seen_status: String(cloud.status ?? "running"),
          created_at: nowCloud, updated_at: nowCloud,
        });
        if (input.idempotency_key) this.store.rememberStart(input.idempotency_key, "codex", trackedCloud.id);
        return { ...cloud, tracked: trackedCloud };
      }
      const deliveredLocal = await prepareAttachments(input.attachments, repo);
      const local = await startLocalCodex({
        prompt: (input.base_sha ? "[Base SHA: " + input.base_sha + "]\n\n" : "") + input.prompt + deliveredLocal.note,
        repo,
        branch: input.branch,
        base_sha: input.base_sha,
        model: codexModel,
        effort: codexEffort,
        name: input.name,
      });
      if (local.ok !== true || typeof local.session_id !== "string") return { ...local, attachments: deliveredLocal.results };
      const nowLocal = new Date().toISOString();
      const trackedLocal = this.store.upsertSession({
        id: local.session_id, engine: "codex", runtime: "local", repo,
        model: codexModel, effort: codexEffort,
        branch: typeof local.branch === "string" ? local.branch : input.branch,
        base_sha: typeof local.base_sha === "string" ? local.base_sha : input.base_sha,
        label: input.label,
        session_url: String(local.session_url),
        title: input.name || input.prompt.slice(0, 120),
        last_seen_status: String(local.status ?? "running"),
        created_at: nowLocal, updated_at: nowLocal,
      });
      if (input.idempotency_key) this.store.rememberStart(input.idempotency_key, "codex", trackedLocal.id);
      return { ...local, tracked: trackedLocal, attachments: deliveredLocal.results };
    }
    const envId = input.environment_id || process.env.CODEX_DEFAULT_ENV_ID;
    const claude = input.engine === "claude";
    if (!claude && !envId) throw new ConnectorError("ENV_REQUIRED", "Pass environment_id or set CODEX_DEFAULT_ENV_ID.");
    if (claude && input.permission_mode !== undefined && !claudePermissionModeSchema.safeParse(input.permission_mode).success) {
      throw new ConnectorError("INVALID_ARGUMENT", "Invalid Claude permission_mode. Use auto, acceptEdits, default, dontAsk, or plan.");
    }
    if (claude && this.launching) throw new ConnectorError("BUSY", "Claude launch already in progress. Check list_sessions.");
    if (claude) this.launching = true;
    let delivered: Awaited<ReturnType<typeof prepareAttachments>> | undefined;
    let confirmedId: string | undefined;
    try {
      const defaults = this.store.modelDefaults.get()[input.engine];
      const model = input.model || defaults.model || undefined;
      const effort = input.effort || defaults.effort || undefined;
      const wantUltracode = claude && (input.ultracode === true || (input.ultracode !== false && defaults.ultracode === true));
      const ultracodeFlag = wantUltracode ? await this.claudeAcceptsEffortUltracode() : false;
      const requested = input.working_dir || input.repo_dir;
      let cwd: string | undefined;
      if (claude) {
        cwd = requested ? allowedPath(requested, checkoutDirs) : await ensureGitStubForRepo(repo);
        if (requested && !fs.existsSync(path.join(cwd, ".git"))) {
          throw new ConnectorError("INVALID_CHECKOUT", "Expected a Git checkout.");
        }
      }
      delivered = await prepareAttachments(input.attachments, repo);
      const context = [claude && "Target repo: " + repo, claude && input.branch && "Branch: " + input.branch, input.base_sha && "Base SHA: " + input.base_sha].filter(Boolean);
      const prompt = withWorkflowKeyword(
        (context.length ? "[" + context.join(", ") + "]\n\n" : "") + input.prompt + delivered.note,
        claude && input.workflow === true,
      );
      const args = claude ? ["--cloud", prompt] : ["cloud", "exec", "--env", envId!];
      if (claude) {
        if (model) args.push("--model", model);
        if (ultracodeFlag) args.push("--effort", "ultracode");
        else if (effort) args.push("--effort", effort);
        args.push("--permission-mode", input.permission_mode ?? claudePermissionMode);
        if (input.environment_id) args.push("--environment", input.environment_id);
        if (input.name) args.push("--name", input.name);
      } else {
        if (input.branch) args.push("--branch", input.branch);
        if (input.attempts) args.push("--attempts", String(input.attempts));
        if (model) args.push("-c", "model=" + JSON.stringify(model));
        if (effort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(effort));
        args.push("--", prompt);
      }
      const upload = !!requested && input.allow_local_upload === true;
      const result = claude ? await runClaudeCloudPty(CLAUDE_BIN, args, {
        cwd, timeoutMs: upload ? 120000 : 90000, trustEmptyStub: !requested,
        trustWorkingDir: upload, allowLocalUpload: upload,
      }) : await runCli(CODEX_BIN, args, { timeoutMs: 90000 });
      const output = result.stdout + "\n" + result.stderr;
      const id = claude ? findClaudeCloudUrl(output)?.id ?? extractClaudeSessionId(output) : extractCodexTaskId(output);
      if (!id) throw cliError(input.engine + " cloud launch (no ID confirmed)", result);
      confirmedId = id;
      const now = new Date().toISOString();
      const tracked = this.store.upsertSession({
        id, engine: input.engine, repo, model, effort: ultracodeFlag ? "xhigh" : effort,
        ultracode: wantUltracode || undefined,
        model_change_status: "launch_requested",
        branch: input.branch, base_sha: input.base_sha, label: input.label,
        session_url: claude ? claudeSessionUrl(id) : codexTaskUrl(id),
        title: input.name || input.prompt.slice(0, 120),
        last_seen_status: claude ? "started" : "pending", created_at: now, updated_at: now,
      });
      if (input.idempotency_key) this.store.rememberStart(input.idempotency_key, input.engine, id);
      const ultracode = wantUltracode
        ? await this.finishClaudeUltracodeStart(id, ultracodeFlag)
        : undefined;
      return {
        ok: true, engine: input.engine, runs_in_cloud: true, session_id: id,
        session_url: tracked.session_url, tracked: this.store.getSession(id) ?? tracked, attachments: delivered.results,
        ...(!claude && (model || effort) ? { note: CODEX_MODEL_NOTE } : {}),
        ...(input.workflow === true ? {
          workflow: true,
          prompt_prefix: "ultracode:",
          workflow_note: "Prefixed this start prompt with the ultracode: keyword. The keyword opts this task into a dynamic workflow when the cloud session treats the launch prompt as user input.",
        } : {}),
        ...(ultracode ? { ultracode } : {}),
      };
    } catch (error) {
      if (!delivered) throw error;
      if (confirmedId) throw new ConnectorError("TRACKING_FAILED",
        "Cloud ID received but local tracking failed. Use track_session after restoring state access.",
        { session_id: confirmedId, attachments: delivered.results });
      const cause = error instanceof ConnectorError ? error :
        new ConnectorError("LAUNCH_UNCONFIRMED", "Check the cloud dashboard before retrying.");
      throw new ConnectorError(cause.code, cause.message, { ...cause.details, attachments: delivered.results });
    } finally {
      if (claude) this.launching = false;
    }
  }

  private effectiveDefaults() {
    const defaults = this.store.modelDefaults.get();
    return {
      ...defaults,
      claude: { ...defaults.claude, permission_mode: claudePermissionMode },
    };
  }

  getDefaultModels(engine?: Engine): Record<string, unknown> {
    const defaults = this.effectiveDefaults();
    const engines: Engine[] = engine ? [engine] : ["claude", "codex", "grok", "opencode", "pi", "omp"];
    return {
      ok: true,
      defaults: engine ? { [engine]: defaults[engine] } : defaults,
      known_models: Object.fromEntries(engines.map((e) => [e, knownModels(e)])),
      note: "Known models are suggestions only; any non-empty model name is accepted. A null default means the engine's own CLI default is used.",
      ...(engines.includes("codex") ? { codex_note: CODEX_MODEL_NOTE, codex_models: codexModelCatalog(), codex_efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] } : {}),
      ...(engines.includes("grok") ? { grok_note: grokEnabled()
        ? "Call engine_status or get_default_model after setting CURSOR_API_KEY; live Grok Build models come from GET /v1/models."
        : "Grok Build is disabled until CURSOR_API_KEY is set." } : {}),
    };
  }

  setDefaultModel(input: { engine: Engine; model: string; effort?: EffortInput; ultracode?: boolean }): Record<string, unknown> {
    if (input.engine !== "claude" && (input.ultracode === true || input.effort === "ultracode")) {
      return unsupportedOnEngine(input.engine, "Ultracode");
    }
    if (input.engine === "codex") {
      const problem = validateCodexChoice(input.model, input.effort);
      if (problem) return { ok: false, engine: "codex", error: problem };
    }
    if (input.engine !== "codex" && input.effort === "ultra") {
      return { ok: false, engine: input.engine, error: "effort ultra is a Codex level." };
    }
    if (input.effort === "ultracode" && input.ultracode === false) {
      throw new ConnectorError("INVALID_ARGUMENT", "effort ultracode cannot be combined with ultracode false.");
    }
    const ultracode = input.ultracode ?? (input.effort === "ultracode" ? true : undefined);
    const effort = input.effort === "ultracode" ? undefined : input.effort;
    this.store.modelDefaults.set(input.engine, input.model, effort, ultracode);
    return {
      ...this.getDefaultModels(input.engine),
      applies_to: "new sessions started without an explicit model or effort",
    };
  }

  async setSessionModel(input: {
    engine: Engine;
    session_id: string;
    model: string;
    effort?: EffortInput;
  }): Promise<Record<string, unknown>> {
    const model = validateModel(input.model);
    if (isLocalEngine(input.engine)) {
      if (input.effort === "ultracode") {
        return unsupportedOnEngine(input.engine, "Ultracode", { session_id: input.session_id, requested_model: model });
      }
      return setLocalSessionModel(this.store, { engine: input.engine, session_id: input.session_id, model, effort: input.effort });
    }
    if (input.engine === "codex") {
      if (input.effort === "ultracode") {
        return unsupportedOnEngine("codex", "Ultracode", {
          session_id: input.session_id,
          session_url: this.store.getSession(input.session_id)?.session_url ?? codexTaskUrl(input.session_id),
          requested_model: model,
          requested_effort: input.effort,
        });
      }
      if (isCloudCodexId(input.session_id)) return setCloudCodexModel(input.session_id, model, input.effort);
      if (isLocalCodexId(input.session_id)) return setLocalCodexModel(input.session_id, model, input.effort);
      const tracked = this.store.getSession(input.session_id);
      return {
        ok: false,
        supported: false,
        engine: "codex",
        session_id: input.session_id,
        session_url: tracked?.session_url ?? codexTaskUrl(input.session_id),
        requested_model: model,
        requested_effort: input.effort ?? null,
        reason: "This is a legacy Codex Cloud task id. Legacy Codex Cloud no longer accepts changes, and its CLI cannot change model or effort. Start a new Codex session instead.",
      };
    }
    if (input.engine === "grok") {
      if (input.effort === "ultracode") {
        return unsupportedOnEngine("grok", "Ultracode", {
          session_id: input.session_id,
          session_url: grokSessionUrl(input.session_id),
          requested_model: model,
          requested_effort: input.effort,
        });
      }
      return {
        ok: false,
        supported: false,
        engine: "grok",
        session_id: input.session_id,
        session_url: grokSessionUrl(input.session_id),
        requested_model: model,
        requested_effort: input.effort ?? null,
        reason: "The Cloud Agents API cannot change the model of an existing agent. Start a new session with the desired model.",
      };
    }

    // An arbitrary value passed to --cloud could be treated as a new session description.
    const match = input.session_id.match(
      /^(?:(?:https?:\/\/)?claude\.ai\/code\/)?((?:session|cse)_[A-Za-z0-9_-]+)\/?(?:\?[^\s]*)?$/,
    );
    if (!match) {
      return {
        ok: false,
        engine: "claude",
        session_id: input.session_id,
        error: "Expected an existing Claude cloud session ID (session_... or cse_...) or its claude.ai/code URL.",
      };
    }
    const id = match[1];
    const tracked = this.store.getSession(id);
    if (!tracked || tracked.engine !== "claude") {
      return {
        ok: false,
        engine: "claude",
        session_id: id,
        session_url: claudeSessionUrl(id),
        error: "Claude session is not in the session registry. Register it with track_session first.",
      };
    }

    const previous = this.modelChanges.get(id) ?? Promise.resolve();
    const change = previous.catch(() => undefined).then(() => this.applyClaudeSessionModel(id, model, input.effort));
    this.modelChanges.set(id, change);
    try {
      return await change;
    } finally {
      if (this.modelChanges.get(id) === change) this.modelChanges.delete(id);
    }
  }

  private async queueClaudeModelCommand(id: string, command: string): Promise<{ ok: boolean; error: string | null }> {
    const res = await runCli(
      CLAUDE_BIN,
      ["-p", command, "--cloud", id, "--output-format", "json"],
      { timeoutMs: 45_000 },
    );
    let parsed: { ok?: boolean; error?: string } | null = null;
    for (const line of res.stdout.split("\n")) {
      const text = line.trim();
      if (!text.startsWith("{") || !text.endsWith("}")) continue;
      try {
        parsed = JSON.parse(text);
        break;
      } catch {
        // Ignore non-JSON output.
      }
    }
    const ok = res.exitCode === 0 && parsed?.ok !== false && !parsed?.error;
    return {
      ok,
      error: ok ? null : cliError("Claude model change", res).message,
    };
  }

  private async applyClaudeSessionModel(id: string, model: string, effort?: EffortInput): Promise<Record<string, unknown>> {
    const url = this.store.getSession(id)?.session_url ?? claudeSessionUrl(id);
    const modelCommand = "/model " + model;
    const modelResult = await this.queueClaudeModelCommand(id, modelCommand);
    if (!modelResult.ok) {
      return {
        ok: false,
        supported: true,
        engine: "claude",
        session_id: id,
        session_url: url,
        error: modelResult.error,
        tracked: this.store.getSession(id) ?? null,
      };
    }

    const record = (changes: Partial<TrackedSession>): TrackedSession | null => {
      const current = this.store.getSession(id);
      if (!current) return null;
      return this.store.upsertSession({
        ...current,
        ...changes,
        model_change_status: "queued",
        model_updated_at: new Date().toISOString(),
      });
    };
    let tracked = record({ model });
    const commands = [modelCommand];

    if (effort) {
      const effortCommand = "/effort " + effort;
      const effortResult = await this.queueClaudeModelCommand(id, effortCommand);
      if (!effortResult.ok) {
        return {
          ok: false,
          supported: true,
          partial: true,
          engine: "claude",
          session_id: id,
          session_url: url,
          queued_commands: commands,
          error: "The model change was queued, but the effort change failed: " + effortResult.error,
          tracked: this.store.getSession(id) ?? null,
        };
      }
      commands.push(effortCommand);
      if (effort === "ultracode") tracked = record({ ultracode: true });
      else tracked = record({ effort });
    }

    return {
      ok: true,
      supported: true,
      engine: "claude",
      session_id: id,
      session_url: url,
      status: "queued",
      queued_commands: commands,
      tracked,
      note: effort === "ultracode"
        ? "Queued /effort ultracode through claude -p --cloud. Local -p accepts /effort ultracode, but this cloud follow-up only confirms delivery. Check session_url to see whether the running session applied it."
        : "Queued in the cloud session. The CLI confirms delivery only; check session_url to confirm the session applied the change.",
    };
  }

  private async claudeAcceptsEffortUltracode(): Promise<boolean> {
    const res = await runCli(CLAUDE_BIN, ["--effort", "ultracode", "--help"], { timeoutMs: 10_000, readOnly: true });
    const text = res.stdout + "\n" + res.stderr;
    return res.exitCode === 0 && !/Unknown --effort value ['"]ultracode['"]/i.test(text);
  }

  private async finishClaudeUltracodeStart(id: string, launchedWithFlag: boolean): Promise<Record<string, unknown>> {
    if (launchedWithFlag) {
      return {
        requested: true,
        launch: "flag",
        flag: "--effort ultracode",
        note: "Launched with --effort ultracode. Claude Code documents that this turns ultracode on and sets effort to xhigh.",
      };
    }
    const queued = await this.queueClaudeModelCommand(id, "/effort ultracode");
    const current = this.store.getSession(id);
    if (current && queued.ok) {
      this.store.upsertSession({ ...current, ultracode: true, model_change_status: "queued" });
    }
    return {
      requested: true,
      launch: "queued_follow_up",
      queued_command: "/effort ultracode",
      queued: queued.ok,
      error: queued.error,
      note: "The installed claude CLI did not accept --effort ultracode with this launch, so /effort ultracode was queued as the first follow-up. The CLI confirms delivery only; check session_url to confirm ultracode is on.",
    };
  }

  private async queueClaudeWorkflows(sessionId: string): Promise<Record<string, unknown>> {
    const id = extractClaudeSessionId(sessionId) ?? sessionId;
    const queued = await this.sendMessage({ engine: "claude", session_id: id, message: "/workflows" });
    return {
      supported: true,
      queued: queued.ok === true,
      slash_command: "/workflows",
      cli_output: queued.ok === true ? { ok: true, session_id: queued.session_id, session_url: queued.session_url } : queued,
      progress: null,
      note: "This response only confirms that /workflows was queued. The official CLI does not return workflow progress text. Open session_url to inspect running or finished workflows.",
    };
  }

  async sendMessage(input: {
    engine: Engine;
    session_id: string;
    message: string;
    attachments?: Attachments;
    repo?: string;
    workflow?: boolean;
  }): Promise<Record<string, unknown>> {
    if (input.engine !== "claude" && input.workflow === true) {
      return unsupportedOnEngine(input.engine, "workflow", {
        session_id: input.session_id,
        session_url: sessionUrlFor(input.engine, input.session_id),
      });
    }
    if (input.engine === "claude" && input.workflow === true) {
      return {
        ok: false,
        supported: false,
        engine: "claude",
        session_id: input.session_id,
        session_url: claudeSessionUrl(input.session_id),
        reason: "Ultracode workflows can't be started on a follow-up message; start a new session with workflow: true or ultracode: true",
      };
    }
    if (input.engine === "codex") {
      if (isCloudCodexId(input.session_id)) return sendCloudCodex(input.session_id, input.message);
      if (isLocalCodexId(input.session_id)) return sendLocalCodex(input.session_id, input.message);
      return {
        ok: false,
        supported: false,
        engine: "codex",
        session_id: input.session_id,
        session_url: codexTaskUrl(input.session_id),
        reason: "This is a legacy Codex Cloud task id. Legacy Codex Cloud no longer accepts follow-ups, and its CLI has no follow-up command. Start a new Codex session through this connector instead.",
      };
    }
    if (input.engine === "grok") return this.sendGrokMessage(input);
    if (isLocalEngine(input.engine)) return sendLocalMessage(this.store, { ...input, engine: input.engine });

    if (!/^(?:session|cse)_[A-Za-z0-9_-]{8,}$/.test(input.session_id)) {
      throw new ConnectorError("INVALID_SESSION", "Expected an existing Claude cloud session ID.");
    }
    const target = this.store.getSession(input.session_id)?.repo ?? input.repo;
    const delivered = await prepareAttachments(input.attachments, target);
    const res = await runCli(
      CLAUDE_BIN,
      ["-p", (input.message.startsWith("-") ? " " : "") + input.message + delivered.note, "--cloud", input.session_id, "--output-format", "json"],
      { timeoutMs: 45_000 },
    );

    let parsed: { ok?: boolean; session_id?: string; url?: string; error?: string } | null = null;
    try {
      const firstJsonLine = res.stdout
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.startsWith("{") && l.endsWith("}"));
      if (firstJsonLine) parsed = JSON.parse(firstJsonLine);
    } catch {
      parsed = null;
    }

    const ok = res.exitCode === 0 && parsed?.ok !== false && !parsed?.error;
    const id = parsed?.session_id ?? extractClaudeSessionId(input.session_id) ?? input.session_id;
    const url = parsed?.url ?? claudeSessionUrl(id);
    const errorMsg = parsed?.error ?? (ok ? undefined : (res.stderr || res.stdout).trim());

    const existing = this.store.getSession(id);
    if (existing) {
      if (!ok && errorMsg && /archived/i.test(errorMsg)) {
        this.store.upsertSession({ ...existing, last_seen_status: "archived" });
        this.webhook.enqueue({
          engine: "claude",
          session_id: id,
          event: "finished",
          summary: "Claude cloud session " + id + " is archived and can no longer accept messages.",
          label: existing.label,
          session_url: url,
          timestamp: new Date().toISOString(),
          dedupe_key: "claude:" + id + ":archived",
        });
      } else if (ok) {
        this.store.upsertSession({ ...existing, last_seen_status: "message_queued" });
      }
    }

    if (!ok) {
      const cause = cliError("Claude follow-up", res);
      throw new ConnectorError(cause.code, cause.message, {
        ...cause.details, session_id: id, session_url: url, attachments: delivered.results,
      });
    }
    return {
      ok: true,
      supported: true,
      engine: "claude",
      session_id: id,
      session_url: url,
      attachments: delivered.results,
    };
  }

  async sendSlashCommand(input: {
    engine: Engine;
    session_id: string;
    command: string;
    args?: string;
  }): Promise<Record<string, unknown>> {
    if (isLocalEngine(input.engine)) return sendLocalSlash(this.store, { ...input, engine: input.engine });
    if (input.engine === "codex") {
      return {
        ok: false,
        supported: false,
        engine: "codex",
        session_id: input.session_id,
        session_url: codexTaskUrl(input.session_id),
        reason: "codex cloud CLI does not support slash commands for cloud tasks.",
      };
    }
    if (input.engine === "grok") {
      return {
        ok: false,
        supported: false,
        engine: "grok",
        session_id: input.session_id,
        session_url: grokSessionUrl(input.session_id),
        reason: "The Cloud Agents API has no slash-command endpoint. Send a follow-up with send_message.",
      };
    }

    const normalized = input.command.startsWith("/") ? input.command : "/" + input.command;
    const message = input.args?.trim() ? normalized + " " + input.args.trim() : normalized;
    const res = await this.sendMessage({
      engine: "claude",
      session_id: input.session_id,
      message,
    });
    const commandName = normalized.slice(1).split(/\s+/)[0];
    const workflowCommand = commandName === "deep-research" || commandName === "workflows";
    return {
      ...res,
      slash_command: message,
      ...(workflowCommand ? { workflow_command: true } : {}),
      note: "Queued as a cloud follow-up message. Cloud-supported slash commands execute in the cloud VM; interactive local-TUI-only slash commands are not supported in cloud mode." +
        (workflowCommand
          ? " Bundled or saved workflows such as /deep-research are queued the same way. The CLI confirms delivery only and does not return workflow progress text."
          : ""),
    };
  }

  respondApproval(input: {
    engine: Engine;
    session_id: string;
    decision: "approve" | "deny";
    reason?: string;
    permission_id?: string;
  }): Record<string, unknown> | Promise<Record<string, unknown>> {
    if (input.engine === "codex" && isCloudCodexId(input.session_id)) {
      return { ...cloudApprovalUnsupported(input.session_id), requested_decision: input.decision };
    }
    if (isLocalEngine(input.engine)) {
      return respondLocalApproval(this.store, { ...input, engine: input.engine });
    }
    const url = sessionUrlFor(input.engine, input.session_id);
    const reason = input.engine === "claude"
      ? "Official claude CLI does not expose a cloud permission approval/denial command. Open session_url on claude.ai/code to approve or deny."
      : input.engine === "codex"
        ? "Codex Cloud tasks run autonomously in cloud sandboxes with no CLI approval endpoint."
        : "Grok Build cloud agents have no connector approval endpoint. Open session_url to inspect the run.";
    return {
      ok: false,
      supported: false,
      engine: input.engine,
      session_id: input.session_id,
      requested_decision: input.decision,
      session_url: url,
      reason,
    };
  }

  async stopSession(input: { engine: Engine; session_id: string }): Promise<Record<string, unknown>> {
    if (input.engine === "grok") return this.stopGrokSession(input.session_id);
    if (isLocalEngine(input.engine)) return stopLocalSession(this.store, input.engine, input.session_id);
    if (input.engine === "codex" && isCloudCodexId(input.session_id)) return stopCloudCodex(input.session_id);
    if (input.engine === "codex" && isLocalCodexId(input.session_id)) return stopLocalCodex(input.session_id);
    const url = sessionUrlFor(input.engine, input.session_id);
    return {
      ok: false,
      supported: false,
      engine: input.engine,
      session_id: input.session_id,
      session_url: url,
      reason:
        input.engine === "claude"
          ? "Official claude CLI does not expose a stop/cancel/archive command for cloud sessions (claude stop only stops local --bg processes). Archive or stop via session_url on claude.ai/code."
          : "codex cloud CLI does not expose a stop/cancel command for cloud tasks. Cancel via session_url on chatgpt.com/codex.",
    };
  }

  async archiveSession(input: { engine: Engine; session_id: string; permanent?: boolean }): Promise<Record<string, unknown>> {
    if (input.engine === "grok") return this.archiveGrokSession(input.session_id, input.permanent === true);
    if (isLocalEngine(input.engine)) return archiveLocalSession(this.store, input.engine, input.session_id);
    if (input.engine === "codex" && isCloudCodexId(input.session_id)) return archiveCloudCodex(input.session_id);
    if (input.engine === "codex" && isLocalCodexId(input.session_id)) return archiveLocalCodex(input.session_id);
    const url = sessionUrlFor(input.engine, input.session_id);
    return {
      ok: false,
      supported: false,
      status: "unsupported",
      archived: false,
      engine: input.engine,
      session_id: input.session_id,
      session_url: url,
      reason:
        input.engine === "claude"
          ? "Official claude CLI does not expose an archive command for cloud sessions. Nothing was changed. Archive the session from the sidebar at claude.ai/code via its ⋯ menu, and open session_url to view it."
          : "Official codex cloud CLI does not expose an archive command for cloud tasks (codex archive is for saved sessions). Nothing was changed. Open session_url on chatgpt.com/codex.",
    };
  }

  trackSession(input: {
    engine: Engine;
    session_id: string;
    repo?: string;
    branch?: string;
    label?: string;
    title?: string;
    status?: string;
    notes?: string;
  }): TrackedSession {
    const now = new Date().toISOString();
    const id =
      input.engine === "claude"
        ? extractClaudeSessionId(input.session_id) ?? input.session_id
        : input.engine === "codex"
          ? extractCodexTaskId(input.session_id) ?? input.session_id
          : input.engine === "grok"
            ? extractGrokSessionId(input.session_id) ?? input.session_id
            : input.session_id;
    const url = isLocalEngine(input.engine)
      ? (this.store.getSession(id)?.session_url ?? "local://" + input.engine + "/" + id)
      : sessionUrlFor(input.engine, id);
    return this.store.upsertSession({
      id,
      engine: input.engine,
      repo: repository(input.repo),
      branch: input.branch,
      label: input.label,
      session_url: url,
      title: input.title,
      last_seen_status: input.status || "tracked",
      created_at: now,
      updated_at: now,
      notes: input.notes,
    });
  }

  private async grokEngineStatus(): Promise<Record<string, unknown>> {
    if (!grokEnabled()) {
      return {
        enabled: false,
        auth: { loggedIn: false },
        note: "Grok Build is disabled. Set CURSOR_API_KEY to enable Cloud Agents API access.",
        capabilities: CAPABILITY_MATRICES.grok,
      };
    }
    try {
      const [me, models] = await Promise.all([
        grokRequest<Record<string, unknown>>("GET", "/v1/me", { readOnly: true, timeoutMs: 15_000 }),
        grokRequest<{ items?: { id?: string }[] }>("GET", "/v1/models", { readOnly: true, timeoutMs: 15_000 }),
      ]);
      return {
        enabled: true,
        auth: {
          loggedIn: true,
          apiKeyName: me.apiKeyName ?? null,
          createdAt: me.createdAt ?? null,
          userEmail: me.userEmail ?? null,
        },
        models: (models.items ?? []).map(item => item.id).filter(Boolean),
        quota_note: "GET /v1/me identifies the key. Remaining plan quota is not exposed. Per-agent token usage is available from the usage API.",
        capabilities: CAPABILITY_MATRICES.grok,
      };
    } catch (error) {
      const cause = error instanceof ConnectorError ? error : new ConnectorError("PROVIDER_FAILED", "Grok Build status check failed.");
      return {
        enabled: true,
        auth: { loggedIn: false, error: cause.message },
        error: { code: cause.code, message: cause.message },
        capabilities: CAPABILITY_MATRICES.grok,
      };
    }
  }

  private filterListedSessions(result: Record<string, unknown>, input: { label?: string; status?: string; compact?: boolean }) {
    const match = (row: Record<string, unknown>) => {
      const label = String(row.label ?? "");
      const status = String(row.status ?? row.live_status ?? row.last_seen_status ?? (row.live as { status?: string } | undefined)?.status ?? "");
      if (input.label && label !== input.label) return false;
      if (input.status && status.toLowerCase() !== input.status.toLowerCase()) return false;
      return true;
    };
    for (const engine of ["claude", "codex", "grok", "opencode", "pi", "omp"] as const) {
      const block = result[engine] as { sessions?: Record<string, unknown>[] } | undefined;
      if (!block?.sessions) continue;
      block.sessions = block.sessions.filter(match);
      if (input.compact) {
        block.sessions = block.sessions.map(row => ({
          engine,
          session_id: row.id ?? row.session_id,
          status: row.status ?? row.live_status ?? row.last_seen_status ?? (row.live as { status?: string } | undefined)?.status ?? null,
          title: row.title ?? row.name ?? null,
          label: row.label ?? null,
          session_url: row.session_url ?? row.url ?? null,
          pr_url: row.pr_url ?? (row.target as { prUrl?: string } | undefined)?.prUrl ?? null,
          line: compactLine({ engine, ...row, session_id: row.id ?? row.session_id }),
        }));
      }
    }
    if (input.compact) result.compact = true;
    return result;
  }

  private async listGrokSessions(input: { limit?: number; cursor?: string }): Promise<Record<string, unknown>> {
    if (!grokEnabled()) {
      if (input) {
        throw new ConnectorError("ENGINE_DISABLED", "Grok Build is disabled. Set CURSOR_API_KEY to a Cloud Agents API key, then retry.");
      }
    }
    requireGrok();
    const listed = await grokRequest<{ items?: GrokAgent[]; nextCursor?: string }>("GET", "/v1/agents", {
      readOnly: true,
      query: { limit: Math.min(20, Math.max(1, input.limit ?? 20)), cursor: input.cursor },
    });
    const trackedById = new Map(this.store.listSessions("grok").map(s => [s.id, s]));
    return {
      enabled: true,
      source: "grok_build_api",
      cursor: listed.nextCursor ?? null,
      sessions: (listed.items ?? []).map(agent => {
        const tracked = trackedById.get(agent.id);
        return {
          ...agent,
          session_id: agent.id,
          session_url: agent.url ?? grokSessionUrl(agent.id),
          status: mapGrokStatus(agent.status),
          provider_status: agent.status ?? null,
          tracked: Boolean(tracked),
          label: tracked?.label ?? null,
          title: tracked?.title ?? agent.name ?? null,
        };
      }),
    };
  }

  private async loadGrokSnapshot(id: string) {
    const agent = await grokRequest<GrokAgent>("GET", "/v1/agents/" + encodeURIComponent(id), { readOnly: true });
    let run: GrokRun | null = null;
    if (agent.latestRunId) {
      run = await grokRequest<GrokRun>(
        "GET",
        "/v1/agents/" + encodeURIComponent(id) + "/runs/" + encodeURIComponent(agent.latestRunId),
        { readOnly: true },
      );
    }
    const git = run?.git?.branches?.[0];
    const status = mapGrokStatus(agent.status, run?.status);
    return { agent, run, git, status };
  }

  private async getGrokSession(input: {
    session_id: string;
    include_conversation?: boolean;
    conversation_limit?: number;
    include_artifacts?: boolean;
    artifact_path?: string;
  }): Promise<Record<string, unknown>> {
    requireGrok();
    const id = extractGrokSessionId(input.session_id) ?? input.session_id;
    const { agent, run, git, status } = await this.loadGrokSnapshot(id);
    const tracked = this.store.getSession(id);
    if (tracked && tracked.last_seen_status !== status) {
      this.store.upsertSession({ ...tracked, last_seen_status: status, branch: git?.branch ?? tracked.branch });
    }
    const conversation = input.include_conversation ? await this.readGrokConversation(id, input.conversation_limit ?? 20) : undefined;
    let artifacts: Record<string, unknown> | undefined;
    if (input.include_artifacts || input.artifact_path) {
      const listed = await grokRequest<{ items?: { path: string; sizeBytes?: number; updatedAt?: string }[] }>(
        "GET", "/v1/agents/" + encodeURIComponent(id) + "/artifacts", { readOnly: true },
      );
      artifacts = { supported: true, items: listed.items ?? [] };
      if (input.artifact_path) {
        artifacts.download = await grokRequest<{ url: string; expiresAt: string }>(
          "GET", "/v1/agents/" + encodeURIComponent(id) + "/artifacts/download",
          { readOnly: true, query: { path: input.artifact_path } },
        );
      }
    }
    return {
      engine: "grok",
      session_id: id,
      session_url: agent.url ?? grokSessionUrl(id),
      runs_in_cloud: true,
      status,
      provider_status: agent.status ?? null,
      run_status: run?.status ?? null,
      run_id: run?.id ?? agent.latestRunId ?? null,
      pr_url: git?.prUrl ?? null,
      branch: git?.branch ?? tracked?.branch ?? null,
      last_activity: run?.updatedAt ?? agent.updatedAt ?? null,
      last_message: run?.result ?? conversation?.messages?.at(-1)?.text ?? null,
      waiting_on_input: false,
      waiting_on: status === "running" ? "The agent is still working." : status === "finished" ? "The latest run finished." : "See session_url.",
      agent,
      run,
      tracked: tracked ?? null,
      conversation,
      artifacts,
    };
  }

  private async readGrokConversation(id: string, limit: number) {
    try {
      const body = await grokRequest<{ messages?: GrokConversationMessage[] }>(
        "GET", "/v0/agents/" + encodeURIComponent(id) + "/conversation", { readOnly: true },
      );
      const messages = (body.messages ?? []).slice(-Math.max(1, limit)).map(message => ({
        id: message.id ?? null,
        role: message.type === "user_message" ? "user" : "assistant",
        text: message.text ?? "",
      }));
      return { supported: true, source: "v0_conversation", messages };
    } catch (error) {
      const runs = await grokRequest<{ items?: GrokRun[] }>(
        "GET", "/v1/agents/" + encodeURIComponent(id) + "/runs", { readOnly: true, query: { limit: 20 } },
      );
      const messages = [];
      for (const item of [...(runs.items ?? [])].reverse()) {
        const run = item.result ? item : await grokRequest<GrokRun>(
          "GET", "/v1/agents/" + encodeURIComponent(id) + "/runs/" + encodeURIComponent(item.id), { readOnly: true },
        );
        if (run.result) messages.push({ id: run.id, role: "assistant", text: run.result });
      }
      return {
        supported: true,
        source: "run_results",
        messages: messages.slice(-Math.max(1, limit)),
        note: "The v1 API has no conversation endpoint. Returned final run replies because the legacy conversation read failed." +
          (error instanceof ConnectorError ? " " + error.message : ""),
      };
    }
  }

  private async waitForSession(input: {
    engine: Engine;
    session_id: string;
    repo?: string;
    wait_ms?: number;
  }): Promise<Record<string, unknown>> {
    const deadline = Date.now() + Math.min(120_000, Math.max(0, input.wait_ms ?? 0));
    let latest: Record<string, unknown> = {};
    while (true) {
      latest = await this.getSession({ engine: input.engine, session_id: input.session_id, repo: input.repo });
      const status = String(latest.status ?? latest.live_status ?? "unknown");
      const waiting = latest.waiting_on_input === true;
      if (grokTerminal(status) || waiting || ["finished", "error", "cancelled", "archived", "ready", "completed", "done"].includes(status.toLowerCase())) {
        return {
          engine: input.engine,
          session_id: input.session_id,
          session_url: latest.session_url,
          status,
          waiting_on_input: waiting,
          pr_url: latest.pr_url ?? null,
          branch: latest.branch ?? null,
          last_message: latest.last_message ?? latest.waiting_on ?? null,
          timed_out: false,
        };
      }
      if (Date.now() >= deadline) {
        return {
          engine: input.engine,
          session_id: input.session_id,
          session_url: latest.session_url,
          status,
          waiting_on_input: waiting,
          pr_url: latest.pr_url ?? null,
          last_message: latest.last_message ?? latest.waiting_on ?? null,
          timed_out: true,
        };
      }
      await sleep(1500);
    }
  }

  private async startGrokSession(input: {
    engine: Engine;
    prompt: string;
    attachments?: Attachments;
    repo?: string;
    branch?: string;
    base_sha?: string;
    model?: string;
    name?: string;
    label?: string;
    auto_create_pr?: boolean;
    idempotency_key?: string;
  }, repo: string): Promise<Record<string, unknown>> {
    requireGrok();
    const defaults = this.store.modelDefaults.get().grok;
    const model = input.model || defaults.model || undefined;
    const delivered = await prepareAttachments(input.attachments, repo);
    const images = imageAttachments(input.attachments);
    const prompt = input.prompt + delivered.note;
    const body: Record<string, unknown> = {
      prompt: { text: prompt, ...(images.length ? { images } : {}) },
      repos: [{ url: "https://github.com/" + repo, startingRef: input.branch || input.base_sha || undefined }],
      autoCreatePR: input.auto_create_pr === true,
    };
    if (model) body.model = { id: model };
    if (input.name) body.name = input.name.slice(0, 100);
    if (input.idempotency_key) body.agentId = grokAgentIdFromKey(input.idempotency_key);
    let created: { agent?: GrokAgent; run?: GrokRun };
    try {
      created = await grokRequest("POST", "/v1/agents", { body, timeoutMs: 90_000 });
    } catch (error) {
      if (error instanceof ConnectorError && error.code === "CONFLICT" && input.idempotency_key) {
        const id = grokAgentIdFromKey(input.idempotency_key);
        const existing = await this.getGrokSession({ session_id: id });
        this.store.rememberStart(input.idempotency_key, "grok", id);
        return { ok: true, engine: "grok", runs_in_cloud: true, session_id: id, session_url: existing.session_url, tracked: existing.tracked, idempotent_replay: true };
      }
      if (!delivered.results.length) throw error;
      const cause = error instanceof ConnectorError ? error : new ConnectorError("LAUNCH_UNCONFIRMED", "Check the Grok Build dashboard before retrying.");
      throw new ConnectorError(cause.code, cause.message, { ...cause.details, attachments: delivered.results });
    }
    const id = created.agent?.id;
    if (!id) throw new ConnectorError("LAUNCH_UNCONFIRMED", "Grok Build did not return an agent ID. Check the dashboard before retrying.");
    const now = new Date().toISOString();
    const tracked = this.store.upsertSession({
      id, engine: "grok", repo, model, branch: input.branch, base_sha: input.base_sha, label: input.label,
      session_url: created.agent?.url ?? grokSessionUrl(id),
      title: input.name || input.prompt.slice(0, 120),
      last_seen_status: mapGrokStatus(created.agent?.status, created.run?.status),
      created_at: now, updated_at: now,
    });
    if (input.idempotency_key) this.store.rememberStart(input.idempotency_key, "grok", id);
    return {
      ok: true, engine: "grok", runs_in_cloud: true, session_id: id,
      session_url: tracked.session_url, run_id: created.run?.id ?? created.agent?.latestRunId ?? null,
      tracked, attachments: delivered.results,
    };
  }

  private async sendGrokMessage(input: {
    session_id: string;
    message: string;
    attachments?: Attachments;
    repo?: string;
  }): Promise<Record<string, unknown>> {
    requireGrok();
    const id = extractGrokSessionId(input.session_id) ?? input.session_id;
    const target = this.store.getSession(id)?.repo ?? input.repo;
    const delivered = await prepareAttachments(input.attachments, target);
    const images = imageAttachments(input.attachments);
    const prompt = { text: input.message + delivered.note, ...(images.length ? { images } : {}) };
    try {
      const created = await grokRequest<{ run?: GrokRun }>("POST", "/v1/agents/" + encodeURIComponent(id) + "/runs", {
        body: { prompt }, timeoutMs: 45_000,
      });
      const existing = this.store.getSession(id);
      if (existing) this.store.upsertSession({ ...existing, last_seen_status: "running" });
      return {
        ok: true, supported: true, engine: "grok", session_id: id,
        session_url: grokSessionUrl(id), run_id: created.run?.id ?? null, attachments: delivered.results,
      };
    } catch (error) {
      if (!(error instanceof ConnectorError) || error.code !== "AGENT_BUSY") throw error;
      const steered = await grokRequest<{ delivery?: string; runId?: string }>(
        "POST", "/v1/agents/" + encodeURIComponent(id) + "/runs",
        { body: { prompt, delivery: "steer" }, timeoutMs: 45_000 },
      );
      return {
        ok: true, supported: true, engine: "grok", session_id: id,
        session_url: grokSessionUrl(id), delivery: steered.delivery ?? "steer",
        run_id: steered.runId ?? null, attachments: delivered.results,
      };
    }
  }

  private async stopGrokSession(sessionId: string): Promise<Record<string, unknown>> {
    requireGrok();
    const id = extractGrokSessionId(sessionId) ?? sessionId;
    const { agent, run } = await this.loadGrokSnapshot(id);
    const runId = run?.id ?? agent.latestRunId;
    if (!runId) throw new ConnectorError("SESSION_NOT_FOUND", "No active Grok Build run was found to cancel.");
    await grokRequest("POST", "/v1/agents/" + encodeURIComponent(id) + "/runs/" + encodeURIComponent(runId) + "/cancel");
    const tracked = this.store.getSession(id);
    if (tracked) this.store.upsertSession({ ...tracked, last_seen_status: "cancelled" });
    return { ok: true, supported: true, engine: "grok", session_id: id, run_id: runId, session_url: agent.url ?? grokSessionUrl(id), status: "cancelled" };
  }

  private async archiveGrokSession(sessionId: string, permanent: boolean): Promise<Record<string, unknown>> {
    requireGrok();
    const id = extractGrokSessionId(sessionId) ?? sessionId;
    if (permanent) {
      await grokRequest("DELETE", "/v1/agents/" + encodeURIComponent(id));
      const tracked = this.store.getSession(id);
      if (tracked) this.store.upsertSession({ ...tracked, last_seen_status: "archived" });
      return { ok: true, supported: true, archived: false, deleted: true, engine: "grok", session_id: id, session_url: grokSessionUrl(id) };
    }
    await grokRequest("POST", "/v1/agents/" + encodeURIComponent(id) + "/archive");
    const tracked = this.store.getSession(id);
    if (tracked) this.store.upsertSession({ ...tracked, last_seen_status: "archived" });
    return { ok: true, supported: true, archived: true, deleted: false, engine: "grok", session_id: id, session_url: grokSessionUrl(id), status: "archived" };
  }
}
