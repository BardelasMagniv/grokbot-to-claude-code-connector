// Exercise both transports with disposable state and no session or cloud calls.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const root = fs.mkdtempSync(path.resolve(".tmp-smoke-"));
const port = 3917;
const token = randomUUID();
const init = {
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } },
};
const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
const invalid = {
  jsonrpc: "2.0", id: 3, method: "tools/call",
  params: { name: "track_session", arguments: { engine: "claude", session_id: "cse_" + randomUUID() } },
};

function launch(mode) {
  const child = spawn(process.execPath, ["dist/index.js", "--" + mode], {
    env: {
      ...process.env, MCP_PORT: String(port), MCP_HOST: "127.0.0.1", MCP_AUTH_TOKEN: token,
      DEFAULT_REPO: "", STATE_DIR: path.join(root, mode), POLL_INTERVAL_MS: "0", WEBHOOK_URL: "",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const limit = setTimeout(() => child.kill("SIGKILL"), 120000);
  return { child, async close() {
    child.kill("SIGTERM");
    const [code] = await exited;
    clearTimeout(limit);
    assert.equal(code, 0);
  } };
}

async function check(mode, send) {
  const response = await send(init);
  assert.equal(response.result.serverInfo.name, "grokbot-to-claude-code-connector");
  await send(ready);
  const names = (await send(list)).result.tools.map(tool => tool.name).sort();
  console.log(mode, names.join(", "));
  assert.equal(names.length, 14);
  const failure = (await send(invalid)).result;
  assert.equal(failure.isError, true);
  assert.equal(failure.structuredContent.error.code, "REPO_REQUIRED");
  return names;
}

async function http() {
  const { child, close } = launch("http");
  try {
    const base = "http://127.0.0.1:" + port;
    let health;
    for (let i = 0; i < 600 && child.exitCode === null; i++) {
      try { health = await fetch(base + "/health"); break; }
      catch { await sleep(100); }
    }
    assert.ok(health?.ok);
    console.log("health", await health.json());
    const endpoint = base + "/mcp";
    assert.equal((await fetch(endpoint, { method: "POST" })).status, 401);
    return await check("http", async request => {
      const res = await fetch(endpoint, {
        method: "POST", body: JSON.stringify(request),
        headers: { authorization: "Bearer " + token, "content-type": "application/json",
          accept: "application/json, text/event-stream", "mcp-protocol-version": init.params.protocolVersion },
      });
      assert.ok(res.ok, String(res.status));
      if (request.id) return res.json();
      await res.text();
    });
  } finally { await close(); }
}

async function stdio() {
  const { child, close } = launch("stdio");
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return await check("stdio", async request => {
      child.stdin.write(JSON.stringify(request) + "\n");
      if (request.id) return JSON.parse((await lines.next()).value);
    });
  } finally { await close(); }
}

try { assert.deepEqual(await http(), await stdio()); }
finally { fs.rmSync(root, { recursive: true, force: true }); }
