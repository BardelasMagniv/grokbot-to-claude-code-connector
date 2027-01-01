import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

const root = fs.mkdtempSync(path.resolve(".tmp-local-"));
const checkout = path.join(root, "checkout");
const binDir = path.join(root, "bin");
fs.mkdirSync(checkout);
fs.mkdirSync(binDir);
fs.writeFileSync(path.join(checkout, "README.md"), "demo\n");
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
execFileSync("git", ["-c", "user.email=dev@example.com", "-c", "user.name=Dev", "add", "README.md"], { cwd: checkout });
execFileSync("git", ["-c", "user.email=dev@example.com", "-c", "user.name=Dev", "commit", "-qm", "init"], { cwd: checkout });

function installFake(name, fixture) {
  const dest = path.join(binDir, name);
  fs.copyFileSync(path.resolve("test/fixtures", fixture), dest);
  fs.chmodSync(dest, 0o755);
}
installFake("fake-opencode", "fake-opencode.mjs");
installFake("fake-pi", "fake-pi.mjs");
installFake("fake-omp", "fake-pi.mjs");

const opencodeLog = path.join(root, "opencode.jsonl");
const piLog = path.join(root, "pi.jsonl");
Object.assign(process.env, {
  STATE_DIR: root,
  DEFAULT_REPO: "sample/project",
  CHECKOUT_ALLOWED_DIRS: root,
  OPENCODE_BIN: path.join(binDir, "fake-opencode"),
  PI_BIN: path.join(binDir, "fake-pi"),
  OMP_BIN: path.join(binDir, "fake-omp"),
  OPENCODE_AUTO: "false",
  FAKE_OPENCODE_LOG: opencodeLog,
  FAKE_PI_LOG: piLog,
  CLAUDE_BIN: "fake-claude",
  CODEX_BIN: "fake-codex",
  ATTACHMENT_MODE: "url",
});

const { Engines } = await import("../dist/engines.js");
const { StateStore } = await import("../dist/state.js");
const { WebhookNotifier } = await import("../dist/webhook.js");
const { parseOpenCodeListenUrl, parseOpenCodeModel, opencodeServeArgs } = await import("../dist/opencode.js");
const { piRpcArgs } = await import("../dist/pi.js");
const { createServer } = await import("../dist/server.js");

function engines() {
  const store = new StateStore(path.join(root, randomUUID(), "state.json"));
  return new Engines(store, new WebhookNotifier(store));
}

function readLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

before(() => {
  fs.writeFileSync(opencodeLog, "");
  fs.writeFileSync(piLog, "");
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test("argument builders and parsers stay explicit", () => {
  assert.deepEqual(opencodeServeArgs(0), ["serve", "--hostname", "127.0.0.1", "--port", "0"]);
  assert.equal(parseOpenCodeListenUrl("opencode server listening on http://127.0.0.1:4096\n"), "http://127.0.0.1:4096");
  assert.deepEqual(parseOpenCodeModel("anthropic/claude-sonnet-4"), { providerID: "anthropic", modelID: "claude-sonnet-4" });
  assert.deepEqual(piRpcArgs("pi", {
    sessionId: "piabc12345", sessionDir: "/tmp/s", cwd: "/tmp/w", model: "anthropic/sonnet", thinking: "high",
  }), ["--mode", "rpc", "--session-id", "piabc12345", "--session-dir", "/tmp/s", "--approve", "--model", "anthropic/sonnet", "--thinking", "high"]);
  assert.ok(piRpcArgs("omp", {
    sessionId: "ompabc12345", sessionDir: "/tmp/s", cwd: "/tmp/w",
  }).includes("--auto-approve"));
});

test("OpenCode start, follow-up, model switch, diff and stop use the fake server", async () => {
  const service = engines();
  const started = await service.startSession({
    engine: "opencode", repo: "sample/project", prompt: "Add a parser test",
    working_dir: checkout, model: "anthropic/claude-sonnet-4", effort: "high", agent: "build", name: "Parser",
  });
  assert.equal(started.runs_in_cloud, false);
  assert.match(started.session_id, /^ses/);
  const serve = readLog(opencodeLog).find(row => row.args?.[0] === "serve");
  assert.deepEqual(serve.args, ["serve", "--hostname", "127.0.0.1", "--port", "0"]);
  const created = readLog(opencodeLog).find(row => row.path === "/session" && row.method === "POST");
  assert.equal(created.body.agent, "build");
  assert.equal(created.body.model.id, "claude-sonnet-4");
  assert.equal(created.body.model.variant, "high");

  const live = await service.getSession({
    engine: "opencode", session_id: started.session_id, include_conversation: true, include_diff: true,
  });
  assert.equal(live.runs_in_cloud, false);
  assert.ok(live.conversation.messages.length >= 1);
  assert.match(String(live.diff), /CHANGED/);

  const sent = await service.sendMessage({ engine: "opencode", session_id: started.session_id, message: "Also cover empty input" });
  assert.equal(sent.delivery, "prompt");
  const prompts = readLog(opencodeLog).filter(row => String(row.path || "").endsWith("/prompt_async"));
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].body.parts[0].text, /empty input/);

  const switched = await service.setSessionModel({
    engine: "opencode", session_id: started.session_id, model: "openai/gpt-5", effort: "medium",
  });
  assert.equal(switched.ok, true);

  const stopped = await service.stopSession({ engine: "opencode", session_id: started.session_id });
  assert.equal(stopped.status, "cancelled");
  await service.archiveSession({ engine: "opencode", session_id: started.session_id });
});

test("pi and omp RPC sessions can be steered, retargeted and stopped", async () => {
  for (const engine of ["pi", "omp"]) {
    const service = engines();
    const started = await service.startSession({
      engine, repo: "sample/project", prompt: "Inspect the parser",
      working_dir: checkout, model: "anthropic/claude-sonnet-4", effort: "low",
    });
    assert.equal(started.runs_in_cloud, false);
    const launch = readLog(piLog).find(row => row.bin === engine && row.args?.includes("rpc"));
    assert.ok(launch.args.includes("--session-id"));
    assert.ok(launch.args.includes("--thinking"));
    if (engine === "pi") assert.ok(launch.args.includes("--approve"));
    if (engine === "omp") assert.ok(launch.args.includes("--auto-approve"));

    const sent = await service.sendMessage({ engine, session_id: started.session_id, message: "Focus on empty input" });
    assert.equal(sent.ok, true);
    const commands = readLog(piLog).filter(row => row.command).map(row => row.command.type);
    assert.ok(commands.includes("prompt"));

    const live = await service.getSession({
      engine, session_id: started.session_id, include_conversation: true, include_diff: true,
    });
    assert.equal(live.conversation.supported, true);
    assert.match(String(live.diff), /CHANGED/);

    const switched = await service.setSessionModel({
      engine, session_id: started.session_id, model: "openai/gpt-5", effort: "high",
    });
    assert.equal(switched.ok, true);
    assert.ok(readLog(piLog).some(row => row.command?.type === "set_model" && row.command.modelId === "gpt-5"));

    const stopped = await service.stopSession({ engine, session_id: started.session_id });
    assert.equal(stopped.status, "cancelled");
    await service.archiveSession({ engine, session_id: started.session_id });
  }
});

test("engine_status reports local harness versions and auth", async () => {
  const status = await engines().getEngineStatus();
  assert.equal(status.engines.opencode.version, "1.19.6");
  assert.equal(status.engines.opencode.auth.loggedIn, true);
  assert.equal(status.engines.pi.auth.loggedIn, true);
  assert.equal(status.engines.omp.version, "19.9.1");
  assert.equal(status.default_models.claude.permission_mode, "auto");
});

test("unsupported local approvals stay structured", async () => {
  const service = engines();
  const started = await service.startSession({
    engine: "pi", repo: "sample/project", prompt: "Review", working_dir: checkout,
  });
  const approval = await service.respondApproval({ engine: "pi", session_id: started.session_id, decision: "deny" });
  assert.equal(approval.supported, false);
  await service.archiveSession({ engine: "pi", session_id: started.session_id });
});

test("MCP tool output never includes the OpenCode server password", async () => {
  const store = new StateStore(path.join(root, randomUUID(), "state.json"));
  const service = new Engines(store, new WebhookNotifier(store));
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createServer(service);
  const client = new Client({ name: "test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content.map(part => part.text || "").join("\n");
    return { result, text, data: result.structuredContent };
  };
  const started = await call("start_session", {
    engine: "opencode", repo: "sample/project", prompt: "Add a parser test", working_dir: checkout,
  });
  const sessionId = started.data.session_id;
  const password = store.getSession(sessionId)?.server_password;
  assert.ok(password);
  const outputs = [started];
  outputs.push(await call("get_session", { engine: "opencode", session_id: sessionId, include_conversation: true, include_diff: true }));
  outputs.push(await call("list_sessions", { engine: "opencode" }));
  outputs.push(await call("send_message", { engine: "opencode", session_id: sessionId, message: "Also cover empty input" }));
  outputs.push(await call("stop_session", { engine: "opencode", session_id: sessionId }));
  for (const output of outputs) {
    const blob = output.text + JSON.stringify(output.data);
    assert.equal(blob.includes("server_password"), false);
    assert.equal(blob.includes(password), false);
    assert.equal(blob.includes("OPENCODE_SERVER_PASSWORD"), false);
  }
  await call("archive_session", { engine: "opencode", session_id: sessionId });
  await client.close();
  await server.close();
});

test("MCP tools still expose the original fourteen names", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createServer(engines());
  const client = new Client({ name: "test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  const names = (await client.listTools()).tools.map(tool => tool.name).sort();
  assert.equal(names.length, 14);
  await client.close();
  await server.close();
});
