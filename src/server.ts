import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { attachments } from "./attachments.ts";
import { name, version, selectEngine, claudePermissionModeSchema } from "./config.ts";
import type { Engines } from "./engines.ts";
import { ConnectorError, failure } from "./errors.ts";

const engine = z.enum(["claude", "codex", "grok", "opencode", "pi", "omp"]);
const text = z.string().trim().min(1).max(500).regex(/^[^-\x00-\x1f][^\x00-\x1f]*$/);
const prompt = z.string().trim().min(1).max(24000).regex(/^[^\0]+$/);
const effort = z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).optional().describe("Reasoning effort. ultra is Codex only and the highest Codex level.");
const effortOrUltracode = z.enum(["low", "medium", "high", "xhigh", "max", "ultra", "ultracode"]).optional();
const repo = text.optional().describe("GitHub owner/name. Defaults to DEFAULT_REPO.");
const target = { engine, session_id: z.string().min(1).max(500) };
const metadata = { repo, branch: text.optional(), label: text.optional() };
const pct = z.number().min(0).max(100).optional();
const bool = z.boolean().optional();
type Result = Record<string, unknown>;

function sessionId(engine: string, value: string) {
  const pattern = engine === "claude"
    ? /^(?:https:\/\/claude\.ai\/code\/)?((?:session|cse)_[a-zA-Z0-9_-]{8,})\/?(?:\?\S*)?$/
    : engine === "codex"
      ? /^(?:(?:https:\/\/chatgpt\.com\/codex\/tasks\/)?(task_[a-zA-Z0-9_-]{8,})|(?:codex-local:\/\/)?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}))\/?(?:\?\S*)?$/
      : engine === "grok"
        ? /^(?:https:\/\/(?:www\.)?cursor\.com\/agents(?:\/|\?id=))?(bc[-_][a-zA-Z0-9_-]{6,})\/?(?:\?\S*)?$/
        : engine === "opencode"
          ? /^(?:local:\/\/opencode\/)?(ses[A-Za-z0-9_-]{8,})\/?(?:\?\S*)?$/
          : /^(?:local:\/\/(?:pi|omp)\/)?([A-Za-z0-9][A-Za-z0-9._-]{6,}[A-Za-z0-9])\/?(?:\?\S*)?$/;
  const m = pattern.exec(value);
  const id = m?.[1] ?? m?.[2];
  if (!id) throw new ConnectorError("INVALID_SESSION", "Pass a valid " + engine + " session ID or session URL.");
  return id;
}

export function createServer(engines: Engines) {
  const server = new Server({ name, version }, { capabilities: { tools: {} } });
  const tools: Tool[] = [];
  const handlers = new Map<string, (raw: unknown) => Promise<Result>>();

  function tool<S extends z.ZodRawShape>(name: string, description: string, shape: S,
    handle: (input: z.output<z.ZodObject<S>>) => Result | Promise<Result>) {
    const schema = z.strictObject(shape);
    const { $schema, ...json } = z.toJSONSchema(schema, { target: "draft-7", io: "input" });
    tools.push({ name, description, inputSchema: json as Tool["inputSchema"] });
    handlers.set(name, async raw => {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new ConnectorError("INVALID_ARGUMENT", "Invalid tool arguments.", {
        issues: parsed.error.issues.map(i => ({ field: i.path.join("."), code: i.code })),
      });
      const input = parsed.data;
      if ("session_id" in input && typeof input.session_id === "string" && "engine" in input) {
        Object.assign(input, { session_id: sessionId(String(input.engine), input.session_id) });
      }
      if ("session_ids" in input && Array.isArray(input.session_ids) && "engine" in input) {
        Object.assign(input, { session_ids: input.session_ids.map(id => sessionId(String(input.engine), String(id))) });
      }
      const result = await handle(input);
      if (result.ok === false) {
        const { ok, reason, error, ...details } = result;
        throw new ConnectorError(result.supported === false ? "UNSUPPORTED" : "COMMAND_FAILED",
          String(reason || error || "Operation failed."), details);
      }
      return { ok: true, ...result };
    });
  }

  tool("list_sessions", "List Claude picker and tracked sessions, Codex Cloud tasks, Grok Build agents, or local OpenCode, pi and omp sessions.", {
    engine: z.enum(["all", "claude", "codex", "grok", "opencode", "pi", "omp"]).optional(), env_id: text.optional(),
    limit: z.number().int().min(1).max(20).optional(), cursor: text.optional(),
    label: text.optional(), status: text.optional(), compact: bool,
  }, args => engines.listSessions(args));
  tool("get_session", "Inspect status, conversation and diffs for cloud or local sessions.", {
    engine, session_id: z.string().min(1).max(500).optional(),
    session_ids: z.array(z.string().min(1).max(500)).min(1).max(20).optional(),
    repo, include_diff: bool, attempt: z.number().int().positive().optional(),
    include_conversation: bool, conversation_limit: z.number().int().min(1).max(100).optional(),
    include_artifacts: bool, artifact_path: text.optional(),
    wait_ms: z.number().int().min(0).max(120000).optional(),
    workflows: bool.describe("Claude only. Queue /workflows and return what the CLI exposes."),
  }, args => {
    if (!args.session_id && !args.session_ids?.length) {
      throw new ConnectorError("INVALID_ARGUMENT", "Pass session_id or session_ids.");
    }
    return engines.getSession(args);
  });
  tool("start_session", "Start a cloud or local session once. Binary attachments publish a dedicated Git branch when enabled.", {
    engine, prompt, ...metadata, attachments, base_sha: text.optional(), model: text.optional(), effort,
    permission_mode: claudePermissionModeSchema.optional().describe("Claude Code permission mode for this session. Defaults to CLAUDE_PERMISSION_MODE, or auto if unset."),
    environment_id: text.optional(), name: text.optional(), attempts: z.number().int().min(1).max(4).optional(),
    repo_dir: text.optional(), working_dir: text.optional(), allow_local_upload: bool,
    agent: text.optional().describe("OpenCode agent name, such as build or plan."),
    provider: text.optional().describe("pi or omp provider override."),
    auto_create_pr: bool.describe("Grok Build only. Ask the API to open a pull request when the run completes."),
    idempotency_key: text.optional().describe("Retry-safe start key. A repeated start with the same key returns the original session."),
    ultracode: bool.describe("Claude only. Launch with --effort ultracode when the CLI accepts it."),
    workflow: bool.describe("Claude only. Prefix this prompt with the ultracode: keyword."),
    codex_mode: z.enum(["local", "cloud"]).optional().describe("Codex only. local (default): codex exec in an isolated clone. cloud: Codex Cloud via codex exec --cloud, with follow-ups, steering, stop and model changes."),
  }, args => engines.startSession(args));
  tool("send_message", "Send a follow-up or steering message. Codex Cloud follow-ups require the web UI.", {
    ...target, message: prompt, attachments, repo,
    workflow: bool.describe("Rejected on follow-ups. Claude Code does not start a workflow from the ultracode keyword when a message is queued with -p."),
  }, args => engines.sendMessage(args));
  tool("send_slash_command", "Queue a slash command. Claude queues it as a cloud follow-up. OpenCode runs it on the local server.", {
    ...target, command: text, args: z.string().max(4000).optional(),
  }, args => engines.sendSlashCommand(args));
  tool("respond_approval", "Answer a local OpenCode permission request, or return the web UI link when the engine cannot.", {
    ...target, decision: z.enum(["approve", "deny"]), reason: text.optional(),
    permission_id: text.optional().describe("OpenCode permission request ID."),
  }, args => engines.respondApproval(args));
  tool("stop_session", "Stop a Grok Build run or a local OpenCode, pi or omp session. Cloud Claude and Codex return the web UI link.", target,
    args => engines.stopSession(args));
  tool("archive_session", "Archive a Grok Build agent or a local session, or return the web UI link when unsupported.", {
    ...target, permanent: bool.describe("Grok Build only. Permanently delete the agent instead of archiving it."),
  }, args => engines.archiveSession(args));
  tool("track_session", "Register an existing session for polling and optional webhooks.", {
    ...target, ...metadata, title: text.optional(), status: text.optional(), notes: text.optional(),
  }, args => ({ tracked: engines.trackSession(args) }));
  tool("engine_status", "Check CLI versions, sanitized authentication state, policy, polling and capabilities.", {},
    () => engines.getEngineStatus());
  tool("select_engine", "Recommend an engine using policy and caller-supplied availability and quota signals.", {
    claude_available: bool, claude_exhausted: bool, claude_remaining_pct: pct,
    codex_available: bool, codex_exhausted: bool, codex_remaining_pct: pct,
    grok_available: bool, grok_exhausted: bool, grok_remaining_pct: pct,
    opencode_available: bool, opencode_exhausted: bool, opencode_remaining_pct: pct,
    pi_available: bool, pi_exhausted: bool, pi_remaining_pct: pct,
    omp_available: bool, omp_exhausted: bool, omp_remaining_pct: pct, simple_task: bool,
  }, args => selectEngine(args));
  tool("set_default_model", "Save defaults for future starts. Codex Cloud may ignore CLI config.", {
    engine, model: text, effort: effortOrUltracode,
    ultracode: bool.describe("Claude only. Default ultracode for new sessions. Independent of effort and off unless set."),
  }, args => engines.setDefaultModel(args));
  tool("get_default_model", "Read model, effort and Claude permission mode defaults and suggestions.", { engine: engine.optional() },
    args => engines.getDefaultModels(args.engine));
  tool("set_session_model", "Change the model of a tracked Claude, OpenCode, pi or omp session.", {
    ...target, model: text, effort: effortOrUltracode,
  }, args => engines.setSessionModel(args));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    let data: Result;
    try {
      const handle = handlers.get(request.params.name);
      if (!handle) throw new ConnectorError("UNKNOWN_TOOL", "Tool not found.");
      data = await handle(request.params.arguments ?? {});
    } catch (cause) {
      data = failure(cause);
    }
    const serialized = JSON.stringify(data, (key, value) => key === "server_password" ? undefined : value);
    return { isError: data.ok === false, structuredContent: JSON.parse(serialized) as Result, content: [{ type: "text", text: serialized }] };
  });
  return server;
}
