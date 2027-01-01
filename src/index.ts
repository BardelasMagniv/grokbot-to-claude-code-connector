#!/usr/bin/env node
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { httpConfig, maxBytes, name, pollMs, stateDir, version, claudeBin, codexBin, opencodeBin, piBin, ompBin } from "./config.ts";
import { runCli } from "./cli.ts";
import { Engines } from "./engines.ts";
import { Poller } from "./poller.ts";
import { createServer } from "./server.ts";
import { StateStore } from "./state.ts";
import { WebhookNotifier } from "./webhook.ts";

const maxRequestBytes = Math.ceil(maxBytes / 3) * 4 + 256 * 1024;
const mode = process.argv[2] ?? "--stdio";
if (mode === "--help") {
  console.log("Usage: " + name + " [--stdio | --http]");
  process.exit(0);
}
if (!["--stdio", "--http"].includes(mode) || process.argv.length > 3) throw new Error("Use --stdio or --http.");
const config = mode === "--http" ? httpConfig() : undefined;
fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const store = new StateStore(path.join(stateDir, "state.json"));
const webhook = new WebhookNotifier(store);
const engines = new Engines(store, webhook);
const poller = new Poller(store, engines, webhook);
const mcp = createServer(engines);
let listener: http.Server | undefined;
let stopping = false;

function authorized(req: http.IncomingMessage, token: string) {
  if (!token) return true;
  const expected = Buffer.from("Bearer " + token);
  const actual = Buffer.from(req.headers.authorization || "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

let cached: { until: number; value: Promise<Record<string, boolean>> } | undefined;
function availability() {
  if (!cached || cached.until <= Date.now()) {
    const check = async (bin: string) => (await runCli(bin, ["--version"], { timeoutMs: 3000, readOnly: true })).exitCode === 0;
    cached = { until: Date.now() + 30000, value: Promise.all([check(claudeBin), check(codexBin), check(opencodeBin), check(piBin), check(ompBin)])
      .then(([claude, codex, opencode, pi, omp]) => ({
        claude, codex, grok: Boolean((process.env.CURSOR_API_KEY || "").trim()), opencode, pi, omp,
      })) };
  }
  return cached.value;
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, options: ReturnType<typeof httpConfig>) {
  const respond = (status: number, body: object) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const route = req.url?.split("?")[0];
  if (route === "/health" && req.method === "GET") {
    return respond(200, { ok: true, version, uptime_seconds: Math.floor(process.uptime()), cli: await availability() });
  }
  if (route !== "/mcp") return respond(404, { error: "Not found" });
  if (!authorized(req, options.token)) {
    res.setHeader("WWW-Authenticate", "Bearer");
    return respond(401, { error: "Unauthorized" });
  }
  if (!options.token) {
    const host = req.headers.host || "";
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) ||
      (req.headers.origin && req.headers.origin !== "http://" + host)) {
      return respond(403, { error: "Untrusted host or origin" });
    }
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return respond(405, { error: "Use POST for stateless Streamable HTTP." });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxRequestBytes) return respond(413, { error: "Request too large" });
    chunks.push(chunk);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { return respond(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }); }
  const server = createServer(engines);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once("close", () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  const closed = listener ? new Promise<void>(resolve => listener!.close(() => resolve())) : mcp.close();
  await Promise.all([closed, poller.stop(), webhook.stop()]);
}

if (config) {
  listener = http.createServer((req, res) => {
    void handle(req, res, config).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  listener.listen(config.port, config.host, () => console.error(name + " listening on port " + config.port));
} else {
  await mcp.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: maxRequestBytes }));
  process.stdin.once("end", () => void shutdown());
}
poller.start(pollMs);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => void shutdown());
