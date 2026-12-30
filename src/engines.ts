import { cliError, runCli } from "./cli.ts";
import { prepareAttachments, type Attachments } from "./attachments.ts";
import { ConnectorError } from "./errors.ts";
import { claudePermissionMode, claudePermissionModeSchema, allowedPath, attachmentMode, maxBytes, checkoutDirs, claudeBin as CLAUDE_BIN, codexBin as CODEX_BIN, policy, repository, stateDir } from "./config.ts";
import { findClaudeCloudUrl, runClaudeCloudPty } from "./claude-pty.ts";
import { ClaudeStatusMonitor, normalizeTitle } from "./claude-status.ts";
import fs from "node:fs";
import path from "node:path";
import type { StateStore } from "./state.ts";
import {
  CAPABILITY_MATRICES,
  type CloudEngine,
  type TrackedSession,
} from "./types.ts";
import type { WebhookNotifier } from "./webhook.ts";
import { CODEX_MODEL_NOTE, knownModels, validateModel, type Effort } from "./models.ts";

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
    const [claudeVer, claudeAuth, codexVer, codexAuth] = await Promise.all([
      runCli(CLAUDE_BIN, ["--version"], { timeoutMs: 10_000, readOnly: true }),
      runCli(CLAUDE_BIN, ["auth", "status"], { timeoutMs: 15_000, readOnly: true }),
      runCli(CODEX_BIN, ["--version"], { timeoutMs: 10_000, readOnly: true }),
      runCli(CODEX_BIN, ["login", "status"], { timeoutMs: 15_000, readOnly: true }),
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
        },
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
    engine?: "all" | CloudEngine;
    env_id?: string;
    limit?: number;
    cursor?: string;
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
        source: "codex_cloud_cli_live",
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

    return result;
  }

  async getSession(input: {
    engine: CloudEngine;
    session_id: string;
    repo?: string;
    include_diff?: boolean;
    attempt?: number;
  }): Promise<Record<string, unknown>> {
    const tracked = this.store.getSession(input.session_id);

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
      };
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
    };
  }

  async startSession(input: {
    engine: CloudEngine;
    prompt: string;
    attachments?: Attachments;
    repo?: string;
    branch?: string;
    base_sha?: string;
    model?: string;
    effort?: "low" | "medium" | "high" | "xhigh" | "max";
    permission_mode?: string;
    environment_id?: string;
    name?: string;
    attempts?: number;
    label?: string;
    repo_dir?: string;
    working_dir?: string;
    allow_local_upload?: boolean;
  }): Promise<Record<string, unknown>> {
    const repo = repository(input.repo);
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
      const prompt = (context.length ? "[" + context.join(", ") + "]\n\n" : "") + input.prompt + delivered.note;
      const args = claude ? ["--cloud", prompt] : ["cloud", "exec", "--env", envId!];
      if (claude) {
        if (model) args.push("--model", model);
        if (effort) args.push("--effort", effort);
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
        id, engine: input.engine, repo, model, effort, model_change_status: "launch_requested",
        branch: input.branch, base_sha: input.base_sha, label: input.label,
        session_url: claude ? claudeSessionUrl(id) : codexTaskUrl(id),
        title: input.name || input.prompt.slice(0, 120),
        last_seen_status: claude ? "started" : "pending", created_at: now, updated_at: now,
      });
      return {
        ok: true, engine: input.engine, runs_in_cloud: true, session_id: id,
        session_url: tracked.session_url, tracked, attachments: delivered.results,
        ...(!claude && (model || effort) ? { note: CODEX_MODEL_NOTE } : {}),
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

  getDefaultModels(engine?: CloudEngine): Record<string, unknown> {
    const defaults = this.effectiveDefaults();
    const engines: CloudEngine[] = engine ? [engine] : ["claude", "codex"];
    return {
      ok: true,
      defaults: engine ? { [engine]: defaults[engine] } : defaults,
      known_models: Object.fromEntries(engines.map((e) => [e, knownModels(e)])),
      note: "Known models are suggestions only; any non-empty model name is accepted. A null default means the engine's own CLI default is used.",
      ...(engines.includes("codex") ? { codex_note: CODEX_MODEL_NOTE } : {}),
    };
  }

  setDefaultModel(input: { engine: CloudEngine; model: string; effort?: Effort }): Record<string, unknown> {
    this.store.modelDefaults.set(input.engine, input.model, input.effort);
    return {
      ...this.getDefaultModels(input.engine),
      applies_to: "new sessions started without an explicit model or effort",
    };
  }

  async setSessionModel(input: {
    engine: CloudEngine;
    session_id: string;
    model: string;
    effort?: Effort;
  }): Promise<Record<string, unknown>> {
    const model = validateModel(input.model);
    if (input.engine === "codex") {
      const tracked = this.store.getSession(input.session_id);
      return {
        ok: false,
        supported: false,
        engine: "codex",
        session_id: input.session_id,
        session_url: tracked?.session_url ?? codexTaskUrl(input.session_id),
        requested_model: model,
        requested_effort: input.effort ?? null,
        reason: "Codex Cloud CLI cannot change the model or effort of an existing cloud task. Use session_url in the ChatGPT Codex web UI.",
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

  private async applyClaudeSessionModel(id: string, model: string, effort?: Effort): Promise<Record<string, unknown>> {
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
      tracked = record({ effort });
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
      note: "Queued in the cloud session. The CLI confirms delivery only; check session_url to confirm the session applied the change.",
    };
  }

  async sendMessage(input: {
    engine: CloudEngine;
    session_id: string;
    message: string;
    attachments?: Attachments;
    repo?: string;
  }): Promise<Record<string, unknown>> {
    if (input.engine === "codex") {
      return {
        ok: false,
        supported: false,
        engine: "codex",
        session_id: input.session_id,
        session_url: codexTaskUrl(input.session_id),
        reason: "codex cloud CLI has no follow-up/steering subcommand. Follow up via session_url in ChatGPT Codex web UI.",
      };
    }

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
    engine: CloudEngine;
    session_id: string;
    command: string;
    args?: string;
  }): Promise<Record<string, unknown>> {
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

    const normalized = input.command.startsWith("/") ? input.command : "/" + input.command;
    const message = input.args?.trim() ? normalized + " " + input.args.trim() : normalized;
    const res = await this.sendMessage({
      engine: "claude",
      session_id: input.session_id,
      message,
    });
    return {
      ...res,
      slash_command: message,
      note: "Queued as a cloud follow-up message. Cloud-supported slash commands execute in the cloud VM; interactive local-TUI-only slash commands are not supported in cloud mode.",
    };
  }

  respondApproval(input: {
    engine: CloudEngine;
    session_id: string;
    decision: "approve" | "deny";
    reason?: string;
  }): Record<string, unknown> {
    const url =
      input.engine === "claude"
        ? claudeSessionUrl(input.session_id)
        : codexTaskUrl(input.session_id);
    return {
      ok: false,
      supported: false,
      engine: input.engine,
      session_id: input.session_id,
      requested_decision: input.decision,
      session_url: url,
      reason:
        input.engine === "claude"
          ? "Official claude CLI does not expose a cloud permission approval/denial command. Open session_url on claude.ai/code to approve or deny."
          : "Codex Cloud tasks run autonomously in cloud sandboxes with no CLI approval endpoint.",
    };
  }

  stopSession(input: { engine: CloudEngine; session_id: string }): Record<string, unknown> {
    const url =
      input.engine === "claude"
        ? claudeSessionUrl(input.session_id)
        : codexTaskUrl(input.session_id);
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

  archiveSession(input: { engine: CloudEngine; session_id: string }): Record<string, unknown> {
    const url =
      input.engine === "claude"
        ? claudeSessionUrl(input.session_id)
        : codexTaskUrl(input.session_id);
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
    engine: CloudEngine;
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
        : extractCodexTaskId(input.session_id) ?? input.session_id;
    const url = input.engine === "claude" ? claudeSessionUrl(id) : codexTaskUrl(id);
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
}
