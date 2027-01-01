import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexModelCatalog } from "./codex-local.ts";
import { codexBin, stateDir } from "./config.ts";

export const CODEX_CLOUD_ROOT = process.env.CODEX_CLOUD_ROOT || path.join(stateDir, "codex-cloud-sessions");
const CLOUD_BIN = process.env.CODEX_CLOUD_BIN || codexBin;
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
export const CLOUD_WEB_URL = "https://chatgpt.com/codex";

export const CLOUD_EVIDENCE = {
  model_on_resume: "codex exec resume --cloud -m <model>: \"Error: Cloud resume uses the thread's saved environment and model\" (codex-cli 0.180.0)",
  effort_on_resume: "codex exec resume --help: \"--effort <LEVEL>  Reasoning effort for the conversation (for example, high). Cloud saves it on the thread\"",
  active_turn: "codex exec resume --cloud <id> while a turn runs: \"Error: remote thread already has an active turn\"",
  queue: "codex queue --thread <cloud id>: \"failed to read thread: invalid thread-store request: no rollout found for thread id ...\"",
  legacy: "codex-cli 0.180.0: \"error: unrecognized subcommand 'cloud'\". Changelog: Codex CLI 0.175.0 removed the legacy codex cloud and codex apply commands.",
  tui_model: "Codex CLI reference (Agent Command Center): \"In Cloud chats, you can send images, select a model and reasoning effort for the next turn, and archive or restore chats.\" The /model picker offers \"enter default · s session\"; pressing s reports \"Model changed to <model> <effort> for this session only\".",
  permissions: "Codex CLI: \"Cloud conversations use server-selected permissions.\"",
  diff: "Codex CLI 0.175.0 removed codex apply; codex exec --cloud has no diff option. The cloud workspace is remote, and threads started by exec --cloud were read-only (touch: Read-only file system).",
};

type Effort = string;

interface CloudTurn {
  turn: number;
  kind: "start" | "follow_up" | "steer";
  via: "exec" | "tui";
  prompt: string;
  model: string | null;
  effort: string | null;
  pid: number | null;
  started_at: string;
  ended_at?: string;
  exit_code?: number | null;
  events_file?: string;
  stderr_file?: string;
  interrupted?: boolean;
}

interface ModelChange {
  at: string;
  model: string;
  effort: string | null;
  confirmed_status_line: string | null;
  persisted_after_turn?: boolean;
}

export interface CodexCloudMeta {
  id: string;
  thread_id: string | null;
  runtime: "cloud";
  dir: string;
  environment_id: string | null;
  model: string | null;
  effort: string | null;
  title: string;
  created_at: string;
  updated_at: string;
  stopped_at?: string;
  archived?: boolean;
  tmux: string;
  turns: CloudTurn[];
  model_changes: ModelChange[];
  messages: { role: "user" | "assistant" | "system"; text: string; at: string; kind?: string }[];
  start_error?: string;
}

function metaFile(dir: string): string { return path.join(dir, "meta.json"); }

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readMeta(file: string): CodexCloudMeta | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as CodexCloudMeta; } catch { return null; }
}

export function listCloudMetas(): CodexCloudMeta[] {
  if (!fs.existsSync(CODEX_CLOUD_ROOT)) return [];
  const out: CodexCloudMeta[] = [];
  for (const name of fs.readdirSync(CODEX_CLOUD_ROOT)) {
    const m = readMeta(metaFile(path.join(CODEX_CLOUD_ROOT, name)));
    if (m && m.runtime === "cloud") out.push(m);
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function findCloudMeta(id: string): CodexCloudMeta | null {
  const clean = id.replace(/^codex-cloud:\/\//, "").trim();
  const direct = readMeta(metaFile(path.join(CODEX_CLOUD_ROOT, clean)));
  if (direct) return direct;
  return listCloudMetas().find((m) => m.thread_id === clean || m.id === clean) ?? null;
}

export function isCloudCodexId(id: string): boolean { return findCloudMeta(id) !== null; }

function saveMeta(meta: CodexCloudMeta): void {
  meta.updated_at = new Date().toISOString();
  writeJson(metaFile(meta.dir), meta);
}

function childEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "LANG", "LC_ALL", "USER", "LOGNAME", "SHELL", "TZ", "CODEX_HOME",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.TERM = "xterm-256color";
  return env;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tmux(args: string[]): { code: number; stdout: string } {
  const r = spawnSync("tmux", args, { encoding: "utf8", env: childEnv(), timeout: 15_000 });
  return { code: r.status ?? 1, stdout: r.stdout ?? "" };
}

function pane(meta: CodexCloudMeta, history = 0): string {
  const args = ["capture-pane", "-t", meta.tmux, "-p", "-J"];
  if (history > 0) args.push("-S", "-" + history);
  return tmux(args).stdout;
}

function tmuxAlive(meta: CodexCloudMeta): boolean {
  return tmux(["has-session", "-t", meta.tmux]).code === 0;
}

function pidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
  } catch { return false; }
}

function readEvents(file?: string): Record<string, unknown>[] {
  if (!file || !fs.existsSync(file)) return [];
  const out: Record<string, unknown>[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try { out.push(JSON.parse(line)); } catch { /* partial */ }
  }
  return out;
}

function refreshTurns(meta: CodexCloudMeta): void {
  let changed = false;
  for (const t of meta.turns) {
    if (t.via !== "exec" || t.ended_at) continue;
    const ev = readEvents(t.events_file);
    const done = ev.find((e) => e.type === "turn.completed" || e.type === "turn.failed");
    if (done || !pidAlive(t.pid)) {
      t.ended_at = new Date().toISOString();
      if (!done && !t.interrupted) t.interrupted = true;
      changed = true;
    }
    if (!meta.thread_id) {
      const st = ev.find((e) => e.type === "thread.started");
      if (st && typeof st.thread_id === "string") { meta.thread_id = st.thread_id; changed = true; }
    }
  }
  if (changed) saveMeta(meta);
}

function paneWorking(meta: CodexCloudMeta): boolean {
  if (!meta.thread_id || !tmuxAlive(meta)) return false;
  return /esc to interrupt/.test(pane(meta));
}

export function cloudRunning(meta: CodexCloudMeta): boolean {
  refreshTurns(meta);
  const execRunning = meta.turns.some((t) => t.via === "exec" && !t.ended_at && pidAlive(t.pid));
  return execRunning || paneWorking(meta);
}

function statusLine(meta: CodexCloudMeta): string | null {
  if (!meta.thread_id || !tmuxAlive(meta)) return null;
  const lines = pane(meta, 200).split("\n").map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^GPT-[^·]+·/.test(lines[i]) || /^[A-Z][^·]{2,40} (low|medium|high|xhigh|max|ultra|minimal)\b.*·/.test(lines[i])) return lines[i];
  }
  return null;
}

function parseStatusLine(line: string | null): { model: string | null; effort: string | null } {
  if (!line) return { model: null, effort: null };
  const m = line.match(/^(.*?)\s+(low|medium|high|xhigh|max|ultra|minimal)\b/);
  if (!m) return { model: line.split("·")[0].trim(), effort: null };
  return { model: m[1].trim(), effort: m[2] };
}

async function ensureTui(meta: CodexCloudMeta): Promise<string | null> {
  if (!meta.thread_id) return "Cloud thread id is not known yet.";
  if (tmuxAlive(meta)) return null;
  fs.mkdirSync(meta.dir, { recursive: true });
  const cmd = "cd " + JSON.stringify(meta.dir) + " && " + JSON.stringify(CLOUD_BIN) + " resume --cloud " + meta.thread_id + "; sleep 86400";
  const r = tmux(["new-session", "-d", "-s", meta.tmux, "-x", "220", "-y", "60", cmd]);
  if (r.code !== 0) return "Could not open the Codex Cloud terminal view (tmux).";
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    const p = pane(meta);
    if (/Ask Codex to do anything|esc to interrupt|for agents/.test(p)) { await sleep(1500); return null; }
    if (/Error|error:/.test(p) && !/OpenAI Codex/.test(p)) return "Codex Cloud terminal view failed: " + p.trim().slice(-400);
    await sleep(1000);
  }
  return "Codex Cloud terminal view did not become ready in 40s.";
}

function sendLiteral(meta: CodexCloudMeta, text: string): void {
  tmux(["send-keys", "-t", meta.tmux, "-l", text.replace(/\r?\n/g, " ")]);
}

function sendKey(meta: CodexCloudMeta, key: string): void {
  tmux(["send-keys", "-t", meta.tmux, key]);
}

function launchExec(meta: CodexCloudMeta, kind: "start" | "follow_up", prompt: string, opts: { model?: string | null; effort?: string | null }): CloudTurn {
  const n = meta.turns.length + 1;
  const events = path.join(meta.dir, "turn-" + n + ".jsonl");
  const errs = path.join(meta.dir, "turn-" + n + ".err");
  const out = fs.openSync(events, "a", 0o600);
  const err = fs.openSync(errs, "a", 0o600);
  const args = kind === "start"
    ? ["exec", "--cloud", "--skip-git-repo-check"]
    : ["exec", "resume", "--cloud", "--skip-git-repo-check"];
  if (kind === "start") {
    if (opts.model) args.push("-m", opts.model);
    if (meta.environment_id) args.push("--env", meta.environment_id);
  }
  if (opts.effort) args.push("--effort", opts.effort);
  args.push("--json", prompt);
  const child = spawn(CLOUD_BIN, args, { cwd: meta.dir, env: childEnv(), detached: true, stdio: ["ignore", out, err] });
  child.unref?.();
  fs.closeSync(out); fs.closeSync(err);
  const rec: CloudTurn = {
    turn: n, kind, via: "exec", prompt, model: opts.model ?? meta.model, effort: opts.effort ?? meta.effort,
    pid: child.pid ?? null, started_at: new Date().toISOString(), events_file: events, stderr_file: errs,
  };
  meta.turns.push(rec);
  meta.messages.push({ role: "user", text: prompt, at: rec.started_at, kind });
  saveMeta(meta);
  return rec;
}

function stderrTail(t?: CloudTurn): string | null {
  if (!t?.stderr_file || !fs.existsSync(t.stderr_file)) return null;
  return fs.readFileSync(t.stderr_file, "utf8").split("\n").filter((l) => l.trim() && !/Reading additional input/.test(l)).slice(-5).join("\n") || null;
}

export function cloudStatus(meta: CodexCloudMeta): string {
  if (meta.archived) return "archived";
  if (!meta.thread_id) return meta.start_error ? "error" : "starting";
  if (cloudRunning(meta)) return "running";
  if (meta.stopped_at) return "stopped";
  const last = meta.turns[meta.turns.length - 1];
  if (last?.via === "exec" && last.events_file) {
    const ev = readEvents(last.events_file);
    if (ev.some((e) => e.type === "turn.failed")) return "error";
  }
  return "finished";
}

export async function startCloudCodex(input: { prompt: string; model?: string; effort?: string; environment_id?: string; name?: string }): Promise<Record<string, unknown>> {
  const id = "cloud-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  const dir = path.join(CODEX_CLOUD_ROOT, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  const meta: CodexCloudMeta = {
    id, thread_id: null, runtime: "cloud", dir, environment_id: input.environment_id ?? null,
    model: input.model ?? null, effort: input.effort ?? null, title: input.name || input.prompt.slice(0, 120),
    created_at: now, updated_at: now, tmux: "cfc-" + id, turns: [], model_changes: [], messages: [],
  };
  saveMeta(meta);
  const rec = launchExec(meta, "start", input.prompt, { model: input.model, effort: input.effort });
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && !meta.thread_id) {
    refreshTurns(meta);
    if (rec.ended_at && !meta.thread_id) break;
    await sleep(1000);
  }
  if (!meta.thread_id) {
    meta.start_error = stderrTail(rec) ?? "Codex Cloud did not return a thread id.";
    saveMeta(meta);
    return { ok: false, engine: "codex", runtime: "cloud", session_id: id, error: meta.start_error };
  }
  const tuiErr = await ensureTui(meta);
  const line = statusLine(meta);
  const seen = parseStatusLine(line);
  return {
    ok: true, engine: "codex", runtime: "cloud", runs_in_cloud: true,
    session_id: meta.thread_id, session_url: CLOUD_WEB_URL, status: cloudStatus(meta),
    requested_model: meta.model, requested_effort: meta.effort,
    observed_model: seen.model, observed_effort: seen.effort, observed_source: line ? "Codex terminal status line: " + line : null,
    terminal_view: tuiErr ? "unavailable: " + tuiErr : "ready",
    note: "Started on Codex Cloud with codex exec --cloud. Follow-ups, steering, stop and model changes go through the Codex terminal view of this thread.",
  };
}

function transcriptFromPane(meta: CodexCloudMeta): string[] {
  if (!meta.thread_id || !tmuxAlive(meta)) return [];
  return pane(meta, 5000).split("\n").map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim());
}

export async function getCloudCodex(id: string, opts: { include_diff?: boolean; include_conversation?: boolean; conversation_limit?: number }): Promise<Record<string, unknown>> {
  const meta = findCloudMeta(id);
  if (!meta) return { ok: false, engine: "codex", error: "Unknown Codex Cloud session " + id };
  refreshTurns(meta);
  if (meta.thread_id && !tmuxAlive(meta)) await ensureTui(meta);
  const status = cloudStatus(meta);
  const line = statusLine(meta);
  const seen = parseStatusLine(line);
  const assistant: { text: string; turn: number }[] = [];
  for (const t of meta.turns) {
    for (const e of readEvents(t.events_file)) {
      const item = e.item as { type?: string; text?: string; phase?: string } | undefined;
      if (e.type === "item.completed" && item?.type === "agent_message" && item.text) assistant.push({ text: item.text, turn: t.turn });
    }
  }
  const result: Record<string, unknown> = {
    ok: true, engine: "codex", runtime: "cloud", runs_in_cloud: true,
    session_id: meta.thread_id ?? meta.id, session_url: CLOUD_WEB_URL, status,
    title: meta.title, environment_id: meta.environment_id,
    requested_model: meta.model, requested_effort: meta.effort,
    observed_model: seen.model, observed_effort: seen.effort,
    observed_source: line ? "Codex terminal status line: " + line : null,
    model_changes: meta.model_changes,
    turns: meta.turns.map((t) => ({ turn: t.turn, kind: t.kind, via: t.via, prompt: t.prompt.slice(0, 200), model: t.model, effort: t.effort, started_at: t.started_at, ended_at: t.ended_at ?? null, interrupted: t.interrupted ?? false })),
    last_message: assistant.length ? assistant[assistant.length - 1].text : null,
    stderr_tail: stderrTail(meta.turns[meta.turns.length - 1]),
  };
  if (opts.include_conversation) {
    const limit = Math.max(1, Math.min(200, opts.conversation_limit ?? 40));
    const sent = meta.messages.map((m) => ({ role: m.role, text: m.text, at: m.at, kind: m.kind ?? null }));
    result.conversation = {
      supported: true,
      sent_messages: sent.slice(-limit),
      agent_messages_from_exec_turns: assistant.slice(-limit),
      terminal_transcript: transcriptFromPane(meta).slice(-limit * 3),
      note: "terminal_transcript is the Codex terminal view of the cloud thread and includes replies to messages sent through it.",
    };
  }
  if (opts.include_diff) {
    result.diff = null;
    result.diff_status = "unsupported";
    result.diff_reason = CLOUD_EVIDENCE.diff;
    result.diff_web_url = CLOUD_WEB_URL;
  }
  return result;
}

export async function sendCloudCodex(id: string, message: string): Promise<Record<string, unknown>> {
  const meta = findCloudMeta(id);
  if (!meta) return { ok: false, engine: "codex", error: "Unknown Codex Cloud session " + id };
  if (meta.archived) return { ok: false, engine: "codex", error: "Session is archived." };
  if (!meta.thread_id) return { ok: false, engine: "codex", session_id: meta.id, error: meta.start_error ?? "Cloud thread has not started yet." };
  const tuiErr = await ensureTui(meta);
  if (tuiErr) return { ok: false, engine: "codex", runtime: "cloud", session_id: meta.thread_id, error: tuiErr };
  const running = cloudRunning(meta);
  meta.stopped_at = undefined;
  sendLiteral(meta, message);
  await sleep(800);
  sendKey(meta, "Enter");
  await sleep(4000);
  const after = pane(meta);
  const n = meta.turns.length + 1;
  meta.turns.push({ turn: n, kind: running ? "steer" : "follow_up", via: "tui", prompt: message, model: meta.model, effort: meta.effort, pid: null, started_at: new Date().toISOString() });
  meta.messages.push({ role: "user", text: message, at: new Date().toISOString(), kind: running ? "steer" : "follow_up" });
  saveMeta(meta);
  return {
    ok: true, supported: true, engine: "codex", runtime: "cloud", session_id: meta.thread_id,
    steered_active_turn: running, queued: false,
    working_after_send: /esc to interrupt/.test(after),
    note: running
      ? "The thread was mid-turn. The message was sent with Enter in the Codex terminal view, which steers the active cloud turn."
      : "Follow-up sent as a new turn in the Codex terminal view of the same cloud thread.",
  };
}

export async function stopCloudCodex(id: string): Promise<Record<string, unknown>> {
  const meta = findCloudMeta(id);
  if (!meta) return { ok: false, engine: "codex", error: "Unknown Codex Cloud session " + id };
  const wasRunning = cloudRunning(meta);
  let method: string | null = null;
  if (wasRunning) {
    const tuiErr = meta.thread_id ? await ensureTui(meta) : "no thread";
    if (!tuiErr && paneWorking(meta)) {
      sendKey(meta, "Escape");
      method = "Esc in the Codex terminal view (interrupts the active cloud turn)";
      await sleep(5000);
    }
    if (cloudRunning(meta)) {
      for (const t of meta.turns) {
        if (t.via === "exec" && !t.ended_at && pidAlive(t.pid) && t.pid) {
          try { process.kill(-t.pid, "SIGINT"); } catch { try { process.kill(t.pid, "SIGINT"); } catch { /* gone */ } }
          t.interrupted = true;
          method = (method ? method + "; " : "") + "SIGINT to the codex exec --cloud process running the turn";
        }
      }
      await sleep(4000);
    }
    for (const t of meta.turns) if (!t.ended_at && t.via === "tui") { t.ended_at = new Date().toISOString(); t.interrupted = true; }
  }
  const still = cloudRunning(meta);
  if (!still) meta.stopped_at = new Date().toISOString();
  saveMeta(meta);
  return {
    ok: !still, supported: true, engine: "codex", runtime: "cloud", session_id: meta.thread_id ?? meta.id,
    was_running: wasRunning, method, still_running: still, status: still ? "running" : "stopped",
    note: wasRunning ? "Interrupted the active Codex Cloud turn. A later send_message continues the same thread." : "No turn was running.",
  };
}

function menuEntries(text: string): { num: number; label: string; line: string }[] {
  const out: { num: number; label: string; line: string }[] = [];
  for (const raw of text.split("\n")) {
    const m = raw.match(/^\s*(?:›\s*)?(\d)\.\s+(.+?)\s{2,}/) || raw.match(/^\s*(?:›\s*)?(\d)\.\s+(\S.*?)\s*$/);
    if (m) out.push({ num: Number(m[1]), label: m[2].replace(/\s*\(.*$/, "").trim(), line: raw.trim() });
  }
  return out;
}

function norm(s: string): string { return s.toLowerCase().replace(/[^a-z0-9.]/g, ""); }


function highlightedNum(text: string): number | null {
  const lines = text.split(String.fromCharCode(10)).filter((l) => l.trimStart().startsWith("›") && /›\s*\d\.\s/.test(l));
  if (!lines.length) return null;
  const m = lines[lines.length - 1].match(/(\d)\./);
  return m ? Number(m[1]) : null;
}

async function moveHighlight(meta: CodexCloudMeta, target: number): Promise<void> {
  for (let i = 0; i < 12; i++) {
    const cur = highlightedNum(pane(meta));
    if (cur === null || cur === target) return;
    sendKey(meta, cur < target ? "Down" : "Up");
    await sleep(350);
  }
}

async function waitFor(meta: CodexCloudMeta, re: RegExp, ms = 8000): Promise<string | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const p = pane(meta);
    if (re.test(p)) return p;
    await sleep(500);
  }
  return null;
}

export async function setCloudCodexModel(id: string, model: string, effort?: Effort): Promise<Record<string, unknown>> {
  const meta = findCloudMeta(id);
  if (!meta) return { ok: false, engine: "codex", error: "Unknown Codex Cloud session " + id };
  if (!meta.thread_id) return { ok: false, engine: "codex", session_id: meta.id, error: "Cloud thread has not started yet." };
  const tuiErr = await ensureTui(meta);
  if (tuiErr) return { ok: false, engine: "codex", runtime: "cloud", session_id: meta.thread_id, error: tuiErr };
  if (cloudRunning(meta)) {
    return { ok: false, engine: "codex", runtime: "cloud", session_id: meta.thread_id, error: "The cloud thread is mid-turn. Change the model after the turn ends or after stop_session." };
  }
  const before = statusLine(meta);
  const catalog = codexModelCatalog().models.find((m) => m.slug === model);
  const wanted = catalog?.display_name ?? model;
  sendLiteral(meta, "/model");
  await sleep(700);
  sendKey(meta, "Enter");
  const menu = await waitFor(meta, /Select Model/);
  if (!menu) { sendKey(meta, "Escape"); return { ok: false, engine: "codex", runtime: "cloud", session_id: meta.thread_id, error: "The /model picker did not open." }; }
  const entries = menuEntries(menu);
  const hit = entries.find((e) => norm(e.label) === norm(wanted)) ?? entries.find((e) => norm(e.label) === norm(model));
  if (!hit) {
    sendKey(meta, "Escape");
    return { ok: false, engine: "codex", runtime: "cloud", session_id: meta.thread_id, error: "Model " + model + " is not in the Cloud model picker.", picker: entries.map((e) => e.label) };
  }
  sendLiteral(meta, String(hit.num));
  const effMenu = await waitFor(meta, /Select Reasoning Level/);
  if (!effMenu) { sendKey(meta, "Escape"); return { ok: false, engine: "codex", runtime: "cloud", session_id: meta.thread_id, error: "The reasoning level picker did not open." }; }
  const target = effort ?? parseStatusLine(before).effort ?? meta.effort ?? "high";
  const labels: Record<string, RegExp> = { low: /^Low\b/, medium: /^Medium\b/, high: /^High\b/, xhigh: /^Extra high\b/, max: /^Max\b/, ultra: /^Ultra\b/ };
  let levels = menuEntries(effMenu);
  let choice = levels.find((e) => labels[target]?.test(e.label));
  if (!choice && (target === "max" || target === "ultra")) {
    const more = levels.find((e) => /^More reasoning/.test(e.label));
    if (more) {
      sendLiteral(meta, String(more.num));
      const adv = await waitFor(meta, /Advanced Reasoning/);
      if (adv) { levels = menuEntries(adv); choice = levels.find((e) => labels[target]?.test(e.label)); }
    }
  }
  if (!choice && effort) {
    sendKey(meta, "Escape"); await sleep(500); sendKey(meta, "Escape");
    return { ok: false, engine: "codex", runtime: "cloud", session_id: meta.thread_id, error: "Effort " + effort + " is not offered for " + model + " in the Cloud picker.", picker: levels.map((e) => e.label) };
  }
  if (choice) await moveHighlight(meta, choice.num);
  await sleep(300);
  sendLiteral(meta, "s");
  const done = await waitFor(meta, /for this session only|Saved .* as your default/, 8000);
  await sleep(1000);
  const after = statusLine(meta);
  const seen = parseStatusLine(after);
  const sessionOnly = Boolean(done && /for this session only/.test(done));
  if (!sessionOnly) {
    return { ok: false, engine: "codex", runtime: "cloud", session_id: meta.thread_id, error: "The picker did not confirm a session-only model change.", screen: (done ?? pane(meta)).slice(-600) };
  }
  meta.model = model;
  if (effort) meta.effort = effort;
  meta.model_changes.push({ at: new Date().toISOString(), model, effort: effort ?? null, confirmed_status_line: after });
  saveMeta(meta);
  return {
    ok: true, supported: true, engine: "codex", runtime: "cloud", session_id: meta.thread_id,
    previous_status_line: before, status_line: after, observed_model: seen.model, observed_effort: seen.effort,
    applies: "from the next turn sent to this thread (the change is saved on the thread once the next turn runs)",
    note: "Changed with /model in the Codex terminal view, saved for this session only. The account default in ~/.codex/config.toml is not changed.",
  };
}

export function archiveCloudCodex(id: string): Record<string, unknown> {
  const meta = findCloudMeta(id);
  if (!meta) return { ok: false, engine: "codex", error: "Unknown Codex Cloud session " + id };
  if (cloudRunning(meta)) return { ok: false, engine: "codex", error: "Stop the session before archiving it." };
  meta.archived = true;
  saveMeta(meta);
  if (tmuxAlive(meta)) tmux(["kill-session", "-t", meta.tmux]);
  return { ok: true, engine: "codex", runtime: "cloud", session_id: meta.thread_id ?? meta.id, archived: true, note: "Archived in the fleet only. The cloud thread stays in ChatGPT." };
}

export async function listCloudCodex(): Promise<Record<string, unknown>[]> {
  return listCloudMetas().map((m) => ({
    engine: "codex", runtime: "cloud", id: m.thread_id ?? m.id, session_id: m.thread_id ?? m.id, session_url: CLOUD_WEB_URL,
    title: m.title, status: cloudStatus(m), model: m.model, effort: m.effort, updated_at: m.updated_at,
  }));
}

export function cloudApprovalUnsupported(id: string): Record<string, unknown> {
  return {
    ok: false, supported: false, status: "unsupported", engine: "codex", runtime: "cloud", session_id: id, session_url: CLOUD_WEB_URL,
    reason: "Codex Cloud uses permissions selected by the server, so there is no approval prompt for the terminal to answer.",
    evidence: CLOUD_EVIDENCE.permissions,
  };
}
