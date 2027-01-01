import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Attachments } from "./attachments.ts";
import { prepareAttachments } from "./attachments.ts";
import { ConnectorError } from "./errors.ts";
import { messageText } from "./rpc.ts";
import {
  abortOpenCode, createOpenCodeSession, deleteOpenCodeSession, ensureOpenCodeServer,
  extractOpenCodeMessages, openCodeEngineStatus, promptOpenCode, readOpenCodeDiff,
  readOpenCodeSession, rememberOpenCodeServer, replyOpenCodePermission, runOpenCodeCommand,
  startOpenCodeServer, stopOpenCodeServer, stopUntrackedOpenCodeServer, switchOpenCodeModel,
} from "./opencode.ts";
import {
  piAbort, piEngineStatus, piPrompt, piSetModel, piState, startPiClient, stopPiClient,
  type PiEngine,
} from "./pi.ts";
import type { StateStore } from "./state.ts";
import type { Engine, LocalEngine, TrackedSession } from "./types.ts";
import { CAPABILITY_MATRICES } from "./types.ts";
import { localSessionUrl, prepareWorkspace, workspaceDiff } from "./workspace.ts";
import { stateDir } from "./config.ts";

export function isLocalEngine(engine: string): engine is LocalEngine {
  return engine === "opencode" || engine === "pi" || engine === "omp";
}

function sessionDirFor(engine: LocalEngine, sessionId: string): string {
  return path.join(stateDir, "harness-sessions", engine, sessionId);
}

function requireTracked(store: StateStore, engine: LocalEngine, sessionId: string): TrackedSession {
  const tracked = store.getSession(sessionId);
  if (!tracked || tracked.engine !== engine) {
    throw new ConnectorError("SESSION_NOT_FOUND", "No tracked " + engine + " session " + sessionId + ".");
  }
  if (!tracked.working_dir) {
    throw new ConnectorError("SESSION_NOT_FOUND", "The local workspace for this session is missing.");
  }
  return tracked;
}

function mapOpenCodeStatus(status: string): string {
  if (status === "busy" || status === "retry") return "running";
  if (status === "idle") return "finished";
  return status || "unknown";
}

async function localOpenCodeServer(store: StateStore, tracked: TrackedSession) {
  const server = await ensureOpenCodeServer(tracked.id, tracked.working_dir!, tracked.server_url, tracked.server_password);
  if (server.url !== tracked.server_url || server.password !== tracked.server_password) {
    tracked.server_url = server.url;
    tracked.server_password = server.password;
    store.upsertSession(tracked);
  }
  return server;
}

function recordStatus(store: StateStore, tracked: TrackedSession, live: string): string {
  const status = tracked.last_seen_status === "archived" ? "archived"
    : tracked.last_seen_status === "cancelled" && live !== "running" ? "cancelled" : live;
  if (tracked.last_seen_status !== status) {
    tracked.last_seen_status = status;
    store.upsertSession(tracked);
  }
  return status;
}

function lastTurnError(engine: LocalEngine, messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i] as Record<string, any> | null;
    if (!row) continue;
    const info = engine === "opencode" ? row.info : row;
    if (info?.role === "user") break;
    if (info?.role !== "assistant") continue;
    if (info.errorMessage) return String(info.errorMessage).slice(0, 1000);
    if (info.error) {
      const error = info.error;
      return String(error.data?.message || error.message || error.name || "The model request failed.").slice(0, 1000);
    }
    break;
  }
  return null;
}

export async function localEngineStatus(): Promise<Record<string, unknown>> {
  const [opencode, pi, omp] = await Promise.all([
    openCodeEngineStatus(),
    piEngineStatus("pi"),
    piEngineStatus("omp"),
  ]);
  return {
    opencode: { ...opencode, runs_in_cloud: false, capabilities: CAPABILITY_MATRICES.opencode },
    pi: { ...pi, runs_in_cloud: false, capabilities: CAPABILITY_MATRICES.pi },
    omp: { ...omp, runs_in_cloud: false, capabilities: CAPABILITY_MATRICES.omp },
  };
}

export async function startLocalSession(store: StateStore, input: {
  engine: LocalEngine;
  prompt: string;
  attachments?: Attachments;
  repo: string;
  branch?: string;
  base_sha?: string;
  model?: string;
  effort?: string;
  agent?: string;
  provider?: string;
  name?: string;
  label?: string;
  working_dir?: string;
  repo_dir?: string;
}): Promise<Record<string, unknown>> {
  const delivered = await prepareAttachments(input.attachments, input.repo);
  const workspace = await prepareWorkspace({
    engine: input.engine,
    repo: input.repo,
    branch: input.branch,
    base_sha: input.base_sha,
    working_dir: input.working_dir || input.repo_dir,
  });
  const prompt = input.prompt + delivered.note;
  const now = new Date().toISOString();

  if (input.engine === "opencode") {
    const server = await startOpenCodeServer(workspace.dir);
    let createdId: string | undefined;
    try {
      const created = await createOpenCodeSession(server, {
        title: input.name || input.prompt.slice(0, 120),
        agent: input.agent,
        model: input.model,
        variant: input.effort,
      });
      createdId = created.id;
      rememberOpenCodeServer(created.id, server);
      await promptOpenCode(server, created.id, {
        text: prompt, model: input.model, agent: input.agent, variant: input.effort,
      });
      const tracked = store.upsertSession({
        id: created.id, engine: "opencode", repo: input.repo, model: input.model, effort: input.effort as TrackedSession["effort"],
        branch: workspace.branch ?? input.branch, base_sha: input.base_sha, label: input.label,
        session_url: localSessionUrl("opencode", created.id, workspace.dir),
        title: input.name || created.title || input.prompt.slice(0, 120),
        last_seen_status: "running", created_at: now, updated_at: now,
        working_dir: workspace.dir, agent: input.agent, server_url: server.url, server_password: server.password,
      });
      return {
        ok: true, engine: "opencode", runs_in_cloud: false, session_id: created.id,
        session_url: tracked.session_url, working_dir: workspace.dir, tracked, attachments: delivered.results,
      };
    } catch (error) {
      if (createdId) await stopOpenCodeServer(createdId);
      else stopUntrackedOpenCodeServer(server);
      throw error;
    }
  }

  const sessionId = (input.engine === "omp" ? "omp" : "pi") + randomUUID().replace(/-/g, "");
  const sessionDir = sessionDirFor(input.engine, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  try {
    const client = await startPiClient(input.engine, {
      sessionId, sessionDir, cwd: workspace.dir, model: input.model, provider: input.provider,
      thinking: input.effort, name: input.name,
    });
    await piPrompt(client, prompt, false);
    const tracked = store.upsertSession({
      id: sessionId, engine: input.engine, repo: input.repo, model: input.model, effort: input.effort as TrackedSession["effort"],
      branch: workspace.branch ?? input.branch, base_sha: input.base_sha, label: input.label,
      session_url: localSessionUrl(input.engine, sessionId, workspace.dir),
      title: input.name || input.prompt.slice(0, 120),
      last_seen_status: "running", created_at: now, updated_at: now,
      working_dir: workspace.dir, provider: input.provider, session_dir: sessionDir,
    });
    return {
      ok: true, engine: input.engine, runs_in_cloud: false, session_id: sessionId,
      session_url: tracked.session_url, working_dir: workspace.dir, tracked, attachments: delivered.results,
    };
  } catch (error) {
    await stopPiClient(sessionId);
    throw error;
  }
}

function publicModel(model: unknown): unknown {
  if (!model || typeof model !== "object") return model;
  const m = model as Record<string, unknown>;
  return { provider: m.provider, id: m.id };
}

export async function getLocalSession(store: StateStore, input: {
  engine: LocalEngine;
  session_id: string;
  include_diff?: boolean;
  include_conversation?: boolean;
  conversation_limit?: number;
}): Promise<Record<string, unknown>> {
  const tracked = requireTracked(store, input.engine, input.session_id);
  if (tracked.last_seen_status === "archived" && input.engine === "opencode") {
    return {
      engine: input.engine, session_id: tracked.id, session_url: tracked.session_url, runs_in_cloud: false,
      status: "archived", working_dir: tracked.working_dir, tracked,
      diff: input.include_diff ? await workspaceDiff(tracked.working_dir!) : null,
      model: tracked.model ?? null,
      conversation: input.include_conversation ? { supported: false, messages: [] } : undefined,
    };
  }

  if (input.engine === "opencode") {
    const server = await localOpenCodeServer(store, tracked);
    const live = await readOpenCodeSession(server, tracked.id);
    let liveStatus = mapOpenCodeStatus(String(live.status));
    const error = live.status === "retry" ? (live.statusDetail?.message || "The model request is being retried.")
      : live.status === "idle" ? lastTurnError("opencode", live.messages) : null;
    if (live.status === "idle" && error) liveStatus = "error";
    const status = recordStatus(store, tracked, liveStatus);
    const conversation = input.include_conversation
      ? { supported: true, messages: extractOpenCodeMessages(live.messages, input.conversation_limit ?? 20) }
      : undefined;
    let diff: string | null = null;
    if (input.include_diff) {
      // Git includes newly created files, even when OpenCode's own diff is empty.
      diff = await workspaceDiff(tracked.working_dir!);
      if (!diff) {
        try { diff = await readOpenCodeDiff(server, tracked.id); }
        catch { diff = ""; }
      }
    }
    const last = conversation?.messages?.at(-1)?.text ?? extractOpenCodeMessages(live.messages, 1).at(-1)?.text ?? null;
    return {
      engine: "opencode", session_id: tracked.id, session_url: tracked.session_url, runs_in_cloud: false,
      status, live_status: live.status, working_dir: tracked.working_dir, tracked, diff,
      last_message: last, waiting_on_input: false,
      error: status === "cancelled" ? undefined : error || undefined,
      conversation, artifacts: undefined,
    };
  }

  const client = await startPiClient(input.engine, {
    sessionId: tracked.id,
    sessionDir: tracked.session_dir || sessionDirFor(input.engine, tracked.id),
    cwd: tracked.working_dir!,
    model: tracked.model,
    provider: tracked.provider,
    thinking: tracked.effort,
  });
  const state = await piState(client);
  const streaming = Boolean(state.data?.isStreaming);
  const result = await client.request({ type: "get_messages" }, 30_000);
  if (result.success === false) throw new ConnectorError("CLI_FAILED", result.error || "Could not read messages.");
  const messages = Array.isArray(result.data?.messages) ? result.data!.messages as Record<string, unknown>[] : [];
  const error = streaming ? null : lastTurnError(input.engine, messages);
  const status = recordStatus(store, tracked, streaming ? "running" : error ? "error" : "finished");
  const limit = Math.max(1, input.conversation_limit ?? 20);
  const conversation = input.include_conversation
    ? { supported: true, messages: messages.slice(-limit).map((message, index) => ({
        id: String(message.id ?? index), role: String(message.role ?? "assistant"), text: messageText(message),
      })) }
    : undefined;
  const diff = input.include_diff ? await workspaceDiff(tracked.working_dir!) : null;
  return {
    engine: input.engine, session_id: tracked.id, session_url: tracked.session_url, runs_in_cloud: false,
    status, working_dir: tracked.working_dir, tracked, diff,
    model: publicModel(state.data?.model) ?? tracked.model ?? null,
    error: status === "cancelled" ? undefined : error || undefined,
    thinking: state.data?.thinkingLevel ?? tracked.effort ?? null,
    last_message: [...messages].reverse().filter(m => m.role === "assistant").map(messageText).find(Boolean) ?? null,
    waiting_on_input: false,
    conversation,
  };
}

export async function sendLocalMessage(store: StateStore, input: {
  engine: LocalEngine;
  session_id: string;
  message: string;
  attachments?: Attachments;
  repo?: string;
}): Promise<Record<string, unknown>> {
  const tracked = requireTracked(store, input.engine, input.session_id);
  const delivered = await prepareAttachments(input.attachments, tracked.repo || input.repo);
  const text = input.message + delivered.note;
  if (input.engine === "opencode") {
    const server = await localOpenCodeServer(store, tracked);
    await promptOpenCode(server, tracked.id, { text, model: tracked.model, agent: tracked.agent, variant: tracked.effort });
    store.upsertSession({ ...tracked, last_seen_status: "running" });
    return {
      ok: true, supported: true, engine: "opencode", session_id: tracked.id,
      session_url: tracked.session_url, delivery: "prompt", attachments: delivered.results,
    };
  }
  const client = await startPiClient(input.engine, {
    sessionId: tracked.id,
    sessionDir: tracked.session_dir || sessionDirFor(input.engine, tracked.id),
    cwd: tracked.working_dir!,
    model: tracked.model, provider: tracked.provider, thinking: tracked.effort,
  });
  const sent = await piPrompt(client, text, true);
  store.upsertSession({ ...tracked, last_seen_status: "running" });
  return {
    ok: true, supported: true, engine: input.engine, session_id: tracked.id,
    session_url: tracked.session_url, delivery: sent.delivery, attachments: delivered.results,
  };
}

export async function stopLocalSession(store: StateStore, engine: LocalEngine, sessionId: string) {
  const tracked = requireTracked(store, engine, sessionId);
  if (engine === "opencode") {
    const server = await localOpenCodeServer(store, tracked);
    await abortOpenCode(server, tracked.id);
  } else {
    const client = await startPiClient(engine, {
      sessionId: tracked.id,
      sessionDir: tracked.session_dir || sessionDirFor(engine, tracked.id),
      cwd: tracked.working_dir!,
    });
    await piAbort(client);
  }
  store.upsertSession({ ...tracked, last_seen_status: "cancelled" });
  return { ok: true, supported: true, engine, session_id: tracked.id, session_url: tracked.session_url, status: "cancelled" };
}

export async function archiveLocalSession(store: StateStore, engine: LocalEngine, sessionId: string) {
  const tracked = requireTracked(store, engine, sessionId);
  if (engine === "opencode") {
    try {
      const server = await localOpenCodeServer(store, tracked);
      await abortOpenCode(server, tracked.id);
      await deleteOpenCodeSession(server, tracked.id);
    } catch { /* archive still records local state */ }
    await stopOpenCodeServer(tracked.id);
  } else {
    await stopPiClient(tracked.id);
  }
  store.upsertSession({ ...tracked, last_seen_status: "archived" });
  return { ok: true, supported: true, archived: true, engine, session_id: tracked.id, session_url: tracked.session_url, status: "archived" };
}

export async function setLocalSessionModel(store: StateStore, input: {
  engine: LocalEngine; session_id: string; model: string; effort?: string;
}) {
  const tracked = requireTracked(store, input.engine, input.session_id);
  if (input.engine === "opencode") {
    const server = await localOpenCodeServer(store, tracked);
    const switched = await switchOpenCodeModel(server, tracked.id, input.model, input.effort);
    store.upsertSession({ ...tracked, model: input.model, effort: (input.effort as TrackedSession["effort"]) ?? tracked.effort, model_change_status: "queued" });
    return {
      ok: true, supported: true, engine: "opencode", session_id: tracked.id, session_url: tracked.session_url,
      applied: switched.applied,
      note: switched.applied === "switch"
        ? "OpenCode switched the model for subsequent turns."
        : "This OpenCode build has no live model switch. The next prompt will send the requested model.",
    };
  }
  const client = await startPiClient(input.engine, {
    sessionId: tracked.id,
    sessionDir: tracked.session_dir || sessionDirFor(input.engine, tracked.id),
    cwd: tracked.working_dir!,
  });
  await piSetModel(client, input.model, input.effort);
  store.upsertSession({ ...tracked, model: input.model, effort: (input.effort as TrackedSession["effort"]) ?? tracked.effort, model_change_status: "queued" });
  return {
    ok: true, supported: true, engine: input.engine, session_id: tracked.id, session_url: tracked.session_url,
    note: "The harness applied set_model on the running RPC session.",
  };
}

export async function sendLocalSlash(store: StateStore, input: {
  engine: LocalEngine; session_id: string; command: string; args?: string;
}) {
  const tracked = requireTracked(store, input.engine, input.session_id);
  const normalized = input.command.startsWith("/") ? input.command.slice(1) : input.command;
  if (input.engine === "opencode") {
    const server = await localOpenCodeServer(store, tracked);
    const result = await runOpenCodeCommand(server, tracked.id, normalized, input.args);
    return { ok: true, supported: true, engine: "opencode", session_id: tracked.id, slash_command: "/" + normalized, result };
  }
  return sendLocalMessage(store, {
    engine: input.engine, session_id: input.session_id,
    message: "/" + normalized + (input.args?.trim() ? " " + input.args.trim() : ""),
  });
}

export async function respondLocalApproval(store: StateStore, input: {
  engine: LocalEngine; session_id: string; decision: "approve" | "deny"; permission_id?: string;
}) {
  if (input.engine !== "opencode") {
    return {
      ok: false, supported: false, engine: input.engine, session_id: input.session_id,
      reason: input.engine === "pi"
        ? "Pi has no built-in permission approval protocol. Sessions run with --approve for project trust only."
        : "omp sessions started by this connector use --auto-approve. There is no pending approval to answer.",
    };
  }
  if (!input.permission_id) {
    return {
      ok: false, supported: false, engine: "opencode", session_id: input.session_id,
      reason: "Pass permission_id for the pending OpenCode permission request. OPENCODE_AUTO=true auto-approves when the server exposes pending requests.",
    };
  }
  const tracked = requireTracked(store, "opencode", input.session_id);
  const server = await localOpenCodeServer(store, tracked);
  await replyOpenCodePermission(server, tracked.id, input.permission_id, input.decision);
  return { ok: true, supported: true, engine: "opencode", session_id: tracked.id, decision: input.decision };
}

export function listLocalSessions(store: StateStore, engine: LocalEngine) {
  return {
    source: "local_state_registry",
    sessions: store.listSessions(engine).map(session => ({
      ...session,
      session_id: session.id,
      status: session.last_seen_status,
    })),
  };
}

export function localSessionId(engine: Engine, value: string): string | null {
  if (engine === "opencode") {
    const match = value.match(/^(?:local:\/\/opencode\/)?(ses[A-Za-z0-9_-]{8,})/);
    return match ? match[1] : null;
  }
  if (engine === "pi" || engine === "omp") {
    const match = value.match(new RegExp("^(?:local:\\/\\/" + engine + "\\/)?((?:" + engine + ")[A-Za-z0-9]{8,}|[A-Za-z0-9._-]{8,})$"));
    return match ? match[1] : null;
  }
  return null;
}
