import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { childEnv, killGroup, runCli } from "./cli.ts";
import { opencodeAuto, opencodeBin } from "./config.ts";
import { ConnectorError } from "./errors.ts";

export interface OpenCodeServer {
  child: ChildProcess;
  url: string;
  password: string;
  cwd: string;
}

export interface OpenCodeModel {
  providerID: string;
  modelID: string;
}

const servers = new Map<string, OpenCodeServer>();

export function parseOpenCodeListenUrl(output: string): string | null {
  const match = output.match(/listening on (https?:\/\/[^\s]+)/i);
  return match ? match[1].replace(/\/$/, "") : null;
}

export function parseOpenCodeModel(model?: string): OpenCodeModel | undefined {
  if (!model?.trim()) return undefined;
  const value = model.trim();
  const slash = value.indexOf("/");
  if (slash <= 0) return { providerID: "opencode", modelID: value };
  return { providerID: value.slice(0, slash), modelID: value.slice(slash + 1) };
}

export function opencodeServeArgs(port = 0): string[] {
  return ["serve", "--hostname", "127.0.0.1", "--port", String(port)];
}

export function opencodeAuthHeader(password: string): string {
  return "Basic " + Buffer.from("opencode:" + password).toString("base64");
}

async function request(server: OpenCodeServer, method: string, pathname: string, body?: unknown, timeoutMs = 30_000) {
  const url = new URL(pathname, server.url);
  if (!url.searchParams.has("directory")) url.searchParams.set("directory", server.cwd);
  const options = {
    method,
    headers: {
      authorization: opencodeAuthHeader(server.password),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  let response: Response;
  try {
    response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    try {
      if (method !== "GET") throw new Error("Do not retry writes");
      await sleep(200);
      response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new ConnectorError("CLI_FAILED", "OpenCode " + method + " " + pathname + " could not reach the server.", {}, method === "GET");
    }
  }
  const text = await response.text();
  let parsed: unknown = text;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = text; }
  }
  if (!response.ok) {
    throw new ConnectorError("CLI_FAILED", "OpenCode " + method + " " + pathname + " failed.", {
      status: response.status, body: typeof parsed === "string" ? parsed.slice(0, 500) : parsed,
    });
  }
  return parsed;
}

export async function startOpenCodeServer(cwd: string): Promise<OpenCodeServer> {
  const password = randomBytes(18).toString("base64url");
  const args = opencodeServeArgs(0);
  const child = spawn(opencodeBin, args, {
    cwd, detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...childEnv(), OPENCODE_SERVER_PASSWORD: password },
  });
  let output = "";
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      killGroup(child.pid);
      reject(new ConnectorError("CLI_TIMEOUT", "OpenCode serve did not report a listen URL."));
    }, 20_000);
    const onData = (chunk: Buffer | string) => {
      output += String(chunk);
      const found = parseOpenCodeListenUrl(output);
      if (found) {
        clearTimeout(timer);
        resolve(found);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", () => {
      clearTimeout(timer);
      reject(new ConnectorError("CLI_UNAVAILABLE", "OpenCode CLI is unavailable."));
    });
    child.on("close", code => {
      clearTimeout(timer);
      reject(new ConnectorError("CLI_FAILED", "OpenCode serve exited before it was ready.", { exit_code: code, output: output.slice(0, 500) }));
    });
  });
  for (let i = 0; i < 20; i++) {
    try {
      const health = await fetch(url + "/global/health", {
        headers: { authorization: opencodeAuthHeader(password) },
        signal: AbortSignal.timeout(1000),
      });
      if (health.ok) break;
    } catch { /* retry until the listener accepts connections */ }
    await sleep(150);
  }
  return { child, url, password, cwd };
}

export function rememberOpenCodeServer(sessionId: string, server: OpenCodeServer) {
  servers.set(sessionId, server);
}

export function getOpenCodeServer(sessionId: string): OpenCodeServer | undefined {
  return servers.get(sessionId);
}

export async function ensureOpenCodeServer(sessionId: string, cwd: string, existingUrl?: string, password?: string): Promise<OpenCodeServer> {
  const current = servers.get(sessionId);
  if (current && !current.child.killed && current.child.exitCode == null && current.child.signalCode == null) return current;
  if (existingUrl && password) {
    try {
      const health = await fetch(existingUrl + "/global/health", {
        headers: { authorization: opencodeAuthHeader(password) },
        signal: AbortSignal.timeout(1000),
      });
      if (health.ok) {
        const revived = { child: { killed: false, pid: undefined } as ChildProcess, url: existingUrl, password, cwd };
        servers.set(sessionId, revived);
        return revived;
      }
    } catch { /* start a new server in the same workspace */ }
  }
  const server = await startOpenCodeServer(cwd);
  servers.set(sessionId, server);
  return server;
}

export async function createOpenCodeSession(server: OpenCodeServer, input: {
  title?: string; agent?: string; model?: string; variant?: string;
}): Promise<{ id: string; title?: string }> {
  const model = parseOpenCodeModel(input.model);
  const body: Record<string, unknown> = {};
  if (input.title) body.title = input.title;
  if (input.agent) body.agent = input.agent;
  if (model) body.model = { id: model.modelID, providerID: model.providerID, ...(input.variant ? { variant: input.variant } : {}) };
  const created = await request(server, "POST", "/session", body) as { id?: string; title?: string };
  if (!created?.id) throw new ConnectorError("LAUNCH_UNCONFIRMED", "OpenCode did not return a session ID.");
  return { id: created.id, title: created.title };
}

export async function promptOpenCode(server: OpenCodeServer, sessionId: string, input: {
  text: string; model?: string; agent?: string; variant?: string;
}) {
  const model = parseOpenCodeModel(input.model);
  await request(server, "POST", "/session/" + encodeURIComponent(sessionId) + "/prompt_async", {
    parts: [{ type: "text", text: input.text }],
    ...(model ? { model } : {}),
    ...(input.agent ? { agent: input.agent } : {}),
    ...(input.variant ? { variant: input.variant } : {}),
  });
  if (opencodeAuto) void approveOpenCodePermissions(server, sessionId);
}

export async function switchOpenCodeModel(server: OpenCodeServer, sessionId: string, model: string, variant?: string) {
  const parsed = parseOpenCodeModel(model);
  if (!parsed) throw new ConnectorError("INVALID_ARGUMENT", "Pass a model as provider/model.");
  try {
    await request(server, "POST", "/api/session/" + encodeURIComponent(sessionId) + "/model", {
      model: { id: parsed.modelID, providerID: parsed.providerID, ...(variant ? { variant } : {}) },
    });
    return { applied: "switch" as const };
  } catch {
    return { applied: "next_prompt" as const };
  }
}

export async function abortOpenCode(server: OpenCodeServer, sessionId: string) {
  try {
    await request(server, "POST", "/session/" + encodeURIComponent(sessionId) + "/abort");
  } catch {
    await request(server, "POST", "/api/session/" + encodeURIComponent(sessionId) + "/interrupt");
  }
}

export async function readOpenCodeSession(server: OpenCodeServer, sessionId: string) {
  const [session, statusMap, messages] = await Promise.all([
    request(server, "GET", "/session/" + encodeURIComponent(sessionId)) as Promise<Record<string, unknown>>,
    request(server, "GET", "/session/status") as Promise<Record<string, { type?: string; message?: string; attempt?: number }>>,
    request(server, "GET", "/session/" + encodeURIComponent(sessionId) + "/message") as Promise<unknown>,
  ]);
  return { session, status: statusMap?.[sessionId]?.type ?? "idle", messages, statusDetail: statusMap?.[sessionId] };
}

export async function readOpenCodeDiff(server: OpenCodeServer, sessionId: string): Promise<string> {
  const diff = await request(server, "GET", "/session/" + encodeURIComponent(sessionId) + "/diff");
  if (typeof diff === "string") return diff.slice(0, 60_000);
  return JSON.stringify(diff).slice(0, 60_000);
}

export async function runOpenCodeCommand(server: OpenCodeServer, sessionId: string, command: string, args?: string) {
  return request(server, "POST", "/session/" + encodeURIComponent(sessionId) + "/command", {
    command, arguments: args ?? "",
  });
}

export async function replyOpenCodePermission(server: OpenCodeServer, sessionId: string, permissionId: string, decision: "approve" | "deny") {
  const response = decision === "approve" ? "once" : "reject";
  try {
    await request(server, "POST", "/session/" + encodeURIComponent(sessionId) + "/permissions/" + encodeURIComponent(permissionId), { response });
  } catch {
    await request(server, "POST", "/api/session/" + encodeURIComponent(sessionId) + "/permission/" + encodeURIComponent(permissionId) + "/reply", {
      reply: decision === "approve" ? "once" : "reject",
    });
  }
}

async function approveOpenCodePermissions(server: OpenCodeServer, sessionId: string) {
  for (let i = 0; i < 40; i++) {
    try {
      const pending = await request(server, "GET", "/api/session/" + encodeURIComponent(sessionId) + "/permission") as {
        data?: { id?: string }[] | { id?: string };
      };
      const items = Array.isArray(pending?.data) ? pending.data : pending?.data?.id ? [pending.data] : [];
      for (const item of items) {
        if (item.id) await replyOpenCodePermission(server, sessionId, item.id, "approve");
      }
    } catch { /* permission listing is version-dependent */ }
    await sleep(500);
  }
}

export async function deleteOpenCodeSession(server: OpenCodeServer, sessionId: string) {
  try { await request(server, "DELETE", "/session/" + encodeURIComponent(sessionId)); }
  catch { /* session may already be gone */ }
}

export async function stopOpenCodeServer(sessionId: string) {
  const server = servers.get(sessionId);
  servers.delete(sessionId);
  if (server?.child.pid) killGroup(server.child.pid);
}

export async function openCodeEngineStatus() {
  const [version, providers] = await Promise.all([
    runCli(opencodeBin, ["--version"], { timeoutMs: 10_000, readOnly: true }),
    runCli(opencodeBin, ["providers", "list"], { timeoutMs: 15_000, readOnly: true }),
  ]);
  const text = (providers.stdout + "\n" + providers.stderr).replace(/\u001b\[[0-9;]*m/g, "");
  const loggedIn = providers.exitCode === 0 && !/\b0 credentials\b/.test(text) && /credential/i.test(text);
  return {
    version: version.stdout.trim() || "unknown",
    installed: version.exitCode === 0,
    auth: { loggedIn, detail: text.trim().slice(0, 300) || null },
  };
}

export function stopUntrackedOpenCodeServer(server: OpenCodeServer) {
  killGroup(server.child.pid);
}

export function extractOpenCodeMessages(raw: unknown, limit: number) {
  const rows = Array.isArray(raw) ? raw : [];
  return rows.slice(-Math.max(1, limit)).map((row, index) => {
    const item = row as { info?: { id?: string; role?: string }; parts?: { type?: string; text?: string }[] };
    const text = (item.parts ?? []).filter(part => part.type === "text" && part.text).map(part => part.text).join("\n");
    return { id: item.info?.id ?? String(index), role: item.info?.role ?? "assistant", text };
  });
}
