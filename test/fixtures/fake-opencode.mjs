#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const logFile = process.env.FAKE_OPENCODE_LOG;
function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
}

const args = process.argv.slice(2);
log({ bin: "opencode", args, cwd: process.cwd() });

if (args.includes("--version")) {
  process.stdout.write("1.19.6\n");
  process.exit(0);
}
if (args[0] === "providers" && args[1] === "list") {
  process.stdout.write("Credentials\n1 credential anthropic\n");
  process.exit(0);
}
if (args[0] !== "serve") {
  process.stderr.write("unsupported fake opencode command\n");
  process.exit(1);
}

const sessions = new Map();
let n = 0;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  const body = raw ? JSON.parse(raw) : undefined;
  log({ method: req.method, path: url.pathname, body, directory: url.searchParams.get("directory") });
  const send = (status, payload) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(payload === undefined ? "" : JSON.stringify(payload));
  };
  if (url.pathname === "/global/health") return send(200, { healthy: true, version: "1.19.6" });
  if (url.pathname === "/session" && req.method === "POST") {
    const id = "ses_fake" + String(++n).padStart(10, "0");
    sessions.set(id, { id, title: body?.title || "session", status: "idle", messages: [], model: body?.model || null, agent: body?.agent || null });
    return send(200, sessions.get(id));
  }
  if (url.pathname === "/session/status") {
    return send(200, Object.fromEntries([...sessions.values()].map(s => [s.id, { type: s.status }])));
  }
  const sessionMatch = url.pathname.match(/^\/session\/([^/]+)(?:\/(.*))?$/);
  if (sessionMatch) {
    const session = sessions.get(sessionMatch[1]);
    if (!session) return send(404, { message: "missing" });
    const rest = sessionMatch[2] || "";
    if (!rest && req.method === "GET") return send(200, session);
    if (!rest && req.method === "DELETE") { sessions.delete(session.id); return send(200, true); }
    if (rest === "prompt_async" && req.method === "POST") {
      session.status = "busy";
      session.messages.push({ info: { id: "msg_user", role: "user" }, parts: body?.parts || [] });
      session.messages.push({ info: { id: "msg_asst", role: "assistant" }, parts: [{ type: "text", text: "working on " + (body?.parts?.[0]?.text || "") }] });
      if (body?.model) session.model = body.model;
      fs.writeFileSync(path.join(process.cwd(), "CHANGED.txt"), "updated by opencode\n");
      session.status = "idle";
      res.writeHead(204); res.end(); return;
    }
    if (rest === "message") return send(200, session.messages);
    if (rest === "diff") return send(200, [{ file: "CHANGED.txt", patch: "updated by opencode" }]);
    if (rest === "abort") { session.status = "idle"; return send(200, true); }
    if (rest === "command") return send(200, { ok: true, command: body?.command });
    if (rest.startsWith("permissions/")) return send(200, true);
  }
  if (url.pathname.match(/^\/api\/session\/[^/]+\/model$/) && req.method === "POST") {
    const id = url.pathname.split("/")[3];
    const session = sessions.get(id);
    if (session) session.model = body?.model;
    res.writeHead(204); res.end(); return;
  }
  if (url.pathname.match(/^\/api\/session\/[^/]+\/interrupt$/)) { res.writeHead(204); res.end(); return; }
  if (url.pathname.match(/^\/api\/session\/[^/]+\/permission/)) return send(200, { data: [] });
  send(404, { message: "not found" });
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  process.stdout.write("opencode server listening on http://127.0.0.1:" + address.port + "\n");
});
