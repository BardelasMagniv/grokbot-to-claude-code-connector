import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const root = fs.mkdtempSync(path.resolve(".tmp-grok-"));
Object.assign(process.env, {
  STATE_DIR: root, DEFAULT_REPO: "sample/project", ATTACHMENT_MODE: "url",
  CURSOR_API_KEY: "", CURSOR_API_BASE: "https://api.cursor.com",
  CLAUDE_BIN: "fake-claude", CODEX_BIN: "fake-codex", GH_BIN: "fake-gh",
});

const { Engines } = await import("../dist/engines.js");
const { StateStore } = await import("../dist/state.js");
const { WebhookNotifier } = await import("../dist/webhook.js");
const { createServer } = await import("../dist/server.js");
const { mapGrokStatus, extractGrokSessionId } = await import("../dist/grok.js");

const agentId = "bc-00000000-0000-0000-0000-000000000001";
const runId = "run-00000000-0000-0000-0000-000000000001";
const followRun = "run-00000000-0000-0000-0000-000000000002";
const calls = [];
const originalFetch = globalThis.fetch;
let runStatus = "RUNNING";
let agentStatus = "ACTIVE";
let conversationMode = "ok";

function engines() {
  const store = new StateStore(path.join(root, randomUUID(), "state.json"));
  return new Engines(store, new WebhookNotifier(store));
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

before(() => {
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(String(url));
    if (parsed.hostname !== "api.cursor.com") return originalFetch(url, options);
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, path: parsed.pathname, query: parsed.search, body, auth: options.headers?.authorization });
    if (!process.env.CURSOR_API_KEY) return json(401, { message: "missing" });
    if (parsed.pathname === "/v1/me") return json(200, { apiKeyName: "test-key", createdAt: "2026-01-01T00:00:00.000Z", userEmail: "dev@example.com" });
    if (parsed.pathname === "/v1/models") return json(200, { items: [{ id: "composer-2" }] });
    if (parsed.pathname === "/v1/agents" && method === "GET") {
      return json(200, { items: [{ id: agentId, name: "Parser", status: agentStatus, url: "https://cursor.com/agents/" + agentId, latestRunId: runId }] });
    }
    if (parsed.pathname === "/v1/agents" && method === "POST") {
      if (body?.repos?.[0]?.url !== "https://github.com/sample/project") return json(400, { message: "repository not accessible" });
      return json(200, {
        agent: { id: body.agentId || agentId, name: body.name || "Parser", status: "ACTIVE", url: "https://cursor.com/agents/" + (body.agentId || agentId), latestRunId: runId, autoCreatePR: body.autoCreatePR === true },
        run: { id: runId, agentId: body.agentId || agentId, status: "CREATING" },
      });
    }
    if (parsed.pathname === "/v1/agents/" + agentId && method === "GET") {
      return json(200, { id: agentId, name: "Parser", status: agentStatus, url: "https://cursor.com/agents/" + agentId, latestRunId: runId, updatedAt: "2026-01-01T00:01:00.000Z" });
    }
    if (parsed.pathname === "/v1/agents/" + agentId + "/runs" && method === "GET") {
      return json(200, { items: [{ id: runId, status: runStatus, result: runStatus === "FINISHED" ? "Done." : undefined }] });
    }
    if (parsed.pathname === "/v1/agents/" + agentId + "/runs" && method === "POST") {
      if (runStatus === "RUNNING" && body?.delivery !== "steer") return json(409, { code: "agent_busy", message: "agent_busy" });
      if (body?.delivery === "steer") return json(202, { delivery: "steered", runId });
      runStatus = "RUNNING";
      return json(200, { run: { id: followRun, agentId, status: "CREATING" } });
    }
    if (parsed.pathname.startsWith("/v1/agents/" + agentId + "/runs/") && method === "GET") {
      return json(200, {
        id: parsed.pathname.split("/").at(-1), agentId, status: runStatus, updatedAt: "2026-01-01T00:02:00.000Z",
        result: runStatus === "FINISHED" ? "Added the parser test." : undefined,
        git: { branches: [{ repoUrl: "github.com/sample/project", branch: "cursor/parser", prUrl: "https://github.com/sample/project/pull/7" }] },
      });
    }
    if (parsed.pathname.endsWith("/cancel")) {
      runStatus = "CANCELLED";
      agentStatus = "IDLE";
      return json(200, { id: runId });
    }
    if (parsed.pathname === "/v1/agents/" + agentId + "/archive") {
      agentStatus = "ARCHIVED";
      return json(200, { id: agentId });
    }
    if (parsed.pathname === "/v1/agents/" + agentId && method === "DELETE") return json(200, { id: agentId });
    if (parsed.pathname === "/v0/agents/" + agentId + "/conversation") {
      if (conversationMode === "fail") return json(404, { message: "missing" });
      return json(200, { id: agentId, messages: [
        { id: "m1", type: "user_message", text: "Add a test" },
        { id: "m2", type: "assistant_message", text: "Working" },
        { id: "m3", type: "assistant_message", text: "Done" },
      ] });
    }
    if (parsed.pathname === "/v1/agents/" + agentId + "/artifacts") {
      return json(200, { items: [{ path: "artifacts/screenshot.png", sizeBytes: 12 }] });
    }
    if (parsed.pathname === "/v1/agents/" + agentId + "/artifacts/download") {
      return json(200, { url: "https://example.org/artifact", expiresAt: "2026-01-01T00:15:00.000Z" });
    }
    if (parsed.searchParams.get("force429") || parsed.pathname === "/missing") return json(429, { message: "slow down" });
    return json(404, { message: "not found " + parsed.pathname });
  };
});

afterEach(() => {
  calls.length = 0;
  runStatus = "RUNNING";
  agentStatus = "ACTIVE";
  conversationMode = "ok";
  process.env.CURSOR_API_KEY = "test-key";
});
after(() => {
  globalThis.fetch = originalFetch;
  fs.rmSync(root, { recursive: true, force: true });
});

test("status mapping and session ID parsing stay stable", () => {
  assert.equal(mapGrokStatus("ACTIVE", "CREATING"), "pending");
  assert.equal(mapGrokStatus("ACTIVE", "WAITING_FOR_BACKGROUND_WORK"), "running");
  assert.equal(mapGrokStatus("IDLE", "FINISHED"), "finished");
  assert.equal(mapGrokStatus("ARCHIVED", "FINISHED"), "archived");
  assert.equal(extractGrokSessionId("https://cursor.com/agents/" + agentId), agentId);
});

test("Grok Build stays disabled without CURSOR_API_KEY", async () => {
  process.env.CURSOR_API_KEY = "";
  const service = engines();
  await assert.rejects(service.startSession({ engine: "grok", repo: "sample/project", prompt: "Review" }), { code: "ENGINE_DISABLED" });
  const status = await service.getEngineStatus();
  assert.equal(status.engines.grok.enabled, false);
  const listed = await service.listSessions({ engine: "all" });
  assert.equal(listed.grok.enabled, false);
  assert.equal(calls.length, 0);
});

test("mocked Grok Build start, status, conversation, follow-up, stop and archive", async () => {
  process.env.CURSOR_API_KEY = "test-key";
  const service = engines();
  const started = await service.startSession({
    engine: "grok", repo: "sample/project", prompt: "Add a parser test", branch: "main",
    model: "composer-2", name: "Parser", auto_create_pr: true, label: "bugfix",
    attachments: [{ url: "https://example.org/shot.png" }],
  });
  assert.equal(started.session_id, agentId);
  const create = calls.find(c => c.method === "POST" && c.path === "/v1/agents");
  assert.equal(create.body.autoCreatePR, true);
  assert.equal(create.body.model.id, "composer-2");
  assert.equal(create.body.repos[0].startingRef, "main");
  assert.equal(create.body.prompt.images[0].url, "https://example.org/shot.png");
  assert.equal(create.auth, "Bearer test-key");

  const live = await service.getSession({
    engine: "grok", session_id: agentId, include_conversation: true, conversation_limit: 2, include_artifacts: true,
    artifact_path: "artifacts/screenshot.png",
  });
  assert.equal(live.status, "running");
  assert.equal(live.pr_url, "https://github.com/sample/project/pull/7");
  assert.equal(live.branch, "cursor/parser");
  assert.equal(live.conversation.messages.length, 2);
  assert.equal(live.artifacts.download.url, "https://example.org/artifact");

  const sent = await service.sendMessage({ engine: "grok", session_id: agentId, message: "Also cover empty input" });
  assert.equal(sent.delivery, "steered");

  const listed = await service.listSessions({ engine: "grok", compact: true, label: "bugfix" });
  assert.equal(listed.grok.sessions.length, 1);
  assert.match(listed.grok.sessions[0].line, /grok/);

  const stopped = await service.stopSession({ engine: "grok", session_id: agentId });
  assert.equal(stopped.status, "cancelled");
  const archived = await service.archiveSession({ engine: "grok", session_id: agentId });
  assert.equal(archived.archived, true);
});

test("idempotent Grok starts reuse the first session", async () => {
  process.env.CURSOR_API_KEY = "test-key";
  const service = engines();
  const first = await service.startSession({
    engine: "grok", repo: "sample/project", prompt: "Add a parser test", idempotency_key: "retry-1",
  });
  const second = await service.startSession({
    engine: "grok", repo: "sample/project", prompt: "Add a parser test", idempotency_key: "retry-1",
  });
  assert.equal(second.session_id, first.session_id);
  assert.equal(second.idempotent_replay, true);
  assert.equal(calls.filter(c => c.method === "POST" && c.path === "/v1/agents").length, 1);
});

test("engine_status reports key info and models from the mocked API", async () => {
  process.env.CURSOR_API_KEY = "test-key";
  const status = await engines().getEngineStatus();
  assert.equal(status.engines.grok.enabled, true);
  assert.equal(status.engines.grok.auth.apiKeyName, "test-key");
  assert.deepEqual(status.engines.grok.models, ["composer-2"]);
});

test("existing MCP tool names stay unchanged", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createServer(engines());
  const client = new Client({ name: "test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  const names = (await client.listTools()).tools.map(tool => tool.name).sort();
  assert.deepEqual(names, [
    "archive_session", "engine_status", "get_default_model", "get_session", "list_sessions",
    "respond_approval", "select_engine", "send_message", "send_slash_command", "set_default_model",
    "set_session_model", "start_session", "stop_session", "track_session",
  ]);
  await client.close();
  await server.close();
});
