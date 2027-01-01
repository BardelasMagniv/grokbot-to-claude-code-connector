import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexBin, stateDir } from "./config.ts";


export const CODEX_LOCAL_ROOT = process.env.CODEX_LOCAL_ROOT || path.join(stateDir, "codex-sessions");
const CODEX_BIN = codexBin;
const GH_BIN = process.env.GH_BIN || "gh";
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

export type CodexEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
export const CODEX_EFFORTS: CodexEffort[] = ["low", "medium", "high", "xhigh", "max", "ultra"];

export interface CodexModelInfo {
  slug: string;
  display_name?: string;
  default_effort?: string;
  efforts: string[];
  hidden?: boolean;
}

export function codexModelCatalog(): { models: CodexModelInfo[]; source: string; fetched_at?: string } {
  const file = path.join(CODEX_HOME, "models_cache.json");
  try {
    const cache = JSON.parse(fs.readFileSync(file, "utf8")) as {
      fetched_at?: string;
      models?: { slug?: string; display_name?: string; visibility?: string; default_reasoning_level?: string;
        supported_reasoning_levels?: { effort?: string }[] }[];
    };
    const models = (cache.models ?? [])
      .filter((m) => typeof m.slug === "string")
      .map((m) => ({
        slug: m.slug as string,
        display_name: m.display_name,
        default_effort: m.default_reasoning_level,
        efforts: (m.supported_reasoning_levels ?? []).map((e) => e.effort).filter((e): e is string => typeof e === "string"),
        ...(m.visibility !== "list" ? { hidden: true } : {}),
      }));
    return { models, source: "codex models cache (" + file + ")", fetched_at: cache.fetched_at };
  } catch {
    return { models: [], source: "unavailable" };
  }
}

export function validateCodexChoice(model: string | undefined, effort: string | undefined): string | null {
  if (effort && !(CODEX_EFFORTS as string[]).includes(effort)) {
    return "Unknown Codex effort '" + effort + "'. Supported: " + CODEX_EFFORTS.join(", ") + ".";
  }
  if (!model) return null;
  const info = codexModelCatalog().models.find((m) => m.slug === model);
  if (!info) return null; // unknown model names are passed through to the CLI
  if (effort && info.efforts.length && !info.efforts.includes(effort)) {
    return "Model " + model + " does not support effort '" + effort + "'. Supported: " + info.efforts.join(", ") + ".";
  }
  return null;
}

interface TurnRecord {
  turn: number;
  kind: "start" | "follow_up";
  model: string | null;
  effort: string | null;
  pid: number | null;
  started_at: string;
  ended_at?: string;
  exit_code?: number | null;
  events_file: string;
  stderr_file: string;
}

export interface CodexLocalMeta {
  id: string; // thread id once known; temporary id before
  thread_id: string | null;
  runtime: "local";
  repo: string;
  dir: string; // session root
  workdir: string; // git checkout
  branch: string;
  base_sha: string;
  model: string | null;
  effort: string | null;
  title: string;
  created_at: string;
  updated_at: string;
  stopped_at?: string;
  archived?: boolean;
  pending_follow_ups: string[];
  turns: TurnRecord[];
  start_error?: string;
}

function metaPath(dir: string): string {
  return path.join(dir, "meta.json");
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readMetaFile(file: string): CodexLocalMeta | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as CodexLocalMeta;
  } catch {
    return null;
  }
}

export function listLocalMetas(): CodexLocalMeta[] {
  if (!fs.existsSync(CODEX_LOCAL_ROOT)) return [];
  const out: CodexLocalMeta[] = [];
  for (const name of fs.readdirSync(CODEX_LOCAL_ROOT)) {
    const m = readMetaFile(metaPath(path.join(CODEX_LOCAL_ROOT, name)));
    if (m) out.push(m);
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function findLocalMeta(id: string): CodexLocalMeta | null {
  const clean = id.replace(/^codex-local:\/\//, "").trim();
  const direct = readMetaFile(metaPath(path.join(CODEX_LOCAL_ROOT, clean)));
  if (direct) return direct;
  return listLocalMetas().find((m) => m.thread_id === clean || m.id === clean) ?? null;
}

export function isLocalCodexId(id: string): boolean {
  return findLocalMeta(id) !== null;
}

function saveMeta(meta: CodexLocalMeta): void {
  meta.updated_at = new Date().toISOString();
  writeJson(metaPath(meta.dir), meta);
}

/** Minimal environment for Codex children: no fleet, GitHub or other secrets. */
function codexChildEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "LANG", "LC_ALL", "USER", "LOGNAME", "SHELL", "TZ", "TERM", "CODEX_HOME",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  if (process.env.FAKE_CALLS !== undefined) env.FAKE_CALLS = process.env.FAKE_CALLS; // test harness only
  return {
    ...env,
    NO_COLOR: "1",
    GIT_AUTHOR_NAME: env.GIT_AUTHOR_NAME ?? "Codex (coding fleet)",
    GIT_AUTHOR_EMAIL: "codex-fleet@localhost",
    GIT_COMMITTER_NAME: "Codex (coding fleet)",
    GIT_COMMITTER_EMAIL: "codex-fleet@localhost",
  };
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0" };
}

async function run(bin: string, args: string[], cwd?: string, timeoutMs = 120_000): Promise<{ code: number; stdout: string; stderr: string }> {
  // spawn (not execFile) so test harnesses that mock child_process.spawn intercept these calls too.
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env: bin === "git" || bin === GH_BIN ? gitEnv() : codexChildEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => { stdout += d; });
    child.stderr?.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: 1, stdout, stderr: stderr || e.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
  });
}

function pidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    // Treat zombies as dead.
    try {
      const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      if (state === "Z") return false;
    } catch { /* ignore */ }
    return true;
  } catch {
    return false;
  }
}

function currentTurn(meta: CodexLocalMeta): TurnRecord | undefined {
  return meta.turns[meta.turns.length - 1];
}

export function isRunning(meta: CodexLocalMeta): boolean {
  const t = currentTurn(meta);
  return Boolean(t && t.ended_at === undefined && pidAlive(t.pid));
}

function findRollout(threadId: string | null): string | null {
  if (!threadId) return null;
  const root = path.join(CODEX_HOME, "sessions");
  const stack = [root];
  while (stack.length) {
    const d = stack.pop() as string;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name.endsWith(".jsonl") && e.name.includes(threadId)) return p;
    }
  }
  return null;
}

export interface RolloutSummary {
  rollout_path: string | null;
  turns: { turn: number; model: string | null; effort: string | null }[];
  messages: { role: string; text: string; turn: number }[];
  last_event: string | null;
  completed_turns: number;
  aborted_turns: number;
  errors: string[];
}

export function readRollout(threadId: string | null): RolloutSummary {
  const file = findRollout(threadId);
  const summary: RolloutSummary = { rollout_path: file, turns: [], messages: [], last_event: null, completed_turns: 0, aborted_turns: 0, errors: [] };
  if (!file) return summary;
  let turn = 0;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let d: { type?: string; payload?: Record<string, unknown> };
    try { d = JSON.parse(line); } catch { continue; }
    const p = (d.payload ?? {}) as Record<string, unknown>;
    if (d.type === "turn_context") {
      turn++;
      summary.turns.push({ turn, model: (p.model as string) ?? null, effort: (p.effort as string) ?? null });
    } else if (d.type === "response_item" && p.type === "message") {
      const role = String(p.role ?? "");
      if (role !== "user" && role !== "assistant") continue;
      const content = Array.isArray(p.content) ? p.content as { type?: string; text?: string }[] : [];
      const text = content.map((c) => c.text ?? "").join("").trim();
      if (!text || text.startsWith("<environment_context>") || text.startsWith("<user_instructions>")) continue;
      summary.messages.push({ role, text, turn });
    } else if (d.type === "event_msg") {
      const t = String(p.type ?? "");
      summary.last_event = t;
      if (t === "task_complete") summary.completed_turns++;
      if (t === "turn_aborted") summary.aborted_turns++;
      if (t === "error" || t === "stream_error") summary.errors.push(String(p.message ?? "").slice(0, 500));
    }
  }
  return summary;
}

function readThreadIdFromEvents(file: string): string | null {
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.includes("thread.started")) continue;
      try {
        const d = JSON.parse(line) as { type?: string; thread_id?: string };
        if (d.type === "thread.started" && d.thread_id) return d.thread_id;
      } catch { /* partial line */ }
    }
  } catch { /* not yet */ }
  return null;
}

function eventsFailure(file: string): string | null {
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.includes('"turn.failed"') && !line.includes('"error"')) continue;
      try {
        const d = JSON.parse(line) as { type?: string; error?: { message?: string }; message?: string };
        if (d.type === "turn.failed") return d.error?.message ?? "turn failed";
        if (d.type === "error") return d.message ?? "error";
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return null;
}

function effortArgs(model: string | null, effort: string | null): string[] {
  const args: string[] = [];
  if (model) args.push("-m", model);
  if (effort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(effort));
  return args;
}


const exitedTurns = new WeakMap<TurnRecord, () => boolean>();

function turnExitedFor(t: TurnRecord): boolean {
  const f = exitedTurns.get(t);
  return f ? f() : !pidAlive(t.pid);
}

function launchTurn(meta: CodexLocalMeta, kind: "start" | "follow_up", prompt: string): TurnRecord {
  const n = meta.turns.length + 1;
  const events = path.join(meta.dir, "turn-" + n + ".jsonl");
  const errs = path.join(meta.dir, "turn-" + n + ".stderr.log");
  const last = path.join(meta.dir, "turn-" + n + ".last-message.txt");
  const gitDir = path.join(meta.workdir, ".git");
  // exec resume does not accept -s/--add-dir, so the sandbox is set with -c for both.
  const sandbox = ["-c", 'sandbox_mode="workspace-write"', "-c", "sandbox_workspace_write.network_access=true",
    "-c", "sandbox_workspace_write.writable_roots=" + JSON.stringify([gitDir])];
  const args = kind === "start"
    ? ["exec", ...effortArgs(meta.model, meta.effort), ...sandbox, "--json", "-o", last, "-C", meta.workdir, "--", prompt]
    : ["exec", "resume", meta.thread_id as string, ...effortArgs(meta.model, meta.effort), ...sandbox, "--json", "-o", last, "--", prompt];
  const out = fs.openSync(events, "a");
  const err = fs.openSync(errs, "a");
  const child = spawn(CODEX_BIN, args, {
    cwd: meta.workdir,
    detached: true,
    stdio: ["ignore", out, err],
    env: codexChildEnv(),
  });
  child.unref?.();
  const closeFds = () => { for (const fd of [out, err]) { try { fs.closeSync(fd); } catch { /* closed */ } } };
  const rec: TurnRecord = {
    turn: n, kind, model: meta.model, effort: meta.effort, pid: child.pid ?? null,
    started_at: new Date().toISOString(), events_file: events, stderr_file: errs,
  };
  meta.turns.push(rec);
  saveMeta(meta);
  let exited = false;
  exitedTurns.set(rec, () => exited);
  child.on("error", () => { exited = true; closeFds(); });
  child.on("close", (code) => {
    exited = true;
    closeFds();
    // Reload in case another call changed meta.
    const fresh = readMetaFile(metaPath(meta.dir)) ?? meta;
    const t = fresh.turns.find((x) => x.turn === n);
    if (t && t.ended_at === undefined) {
      t.ended_at = new Date().toISOString();
      t.exit_code = code;
    }
    saveMeta(fresh);
    void drainQueue(fresh.id);
  });
  return rec;
}

async function drainQueue(id: string): Promise<void> {
  const meta = findLocalMeta(id);
  if (!meta || meta.stopped_at || !meta.thread_id) return;
  if (isRunning(meta)) return;
  const next = meta.pending_follow_ups.shift();
  if (next === undefined) return;
  saveMeta(meta);
  launchTurn(meta, "follow_up", next);
}

/** Refresh bookkeeping: mark dead turns ended, learn thread id, start queued follow-ups. */
export async function refreshLocal(meta: CodexLocalMeta): Promise<CodexLocalMeta> {
  let changed = false;
  const t = currentTurn(meta);
  if (t && !meta.thread_id) {
    const tid = readThreadIdFromEvents(t.events_file);
    if (tid) { meta.thread_id = tid; changed = true; }
  }
  if (t && t.ended_at === undefined && !pidAlive(t.pid)) {
    t.ended_at = new Date().toISOString();
    t.exit_code = t.exit_code ?? null;
    changed = true;
  }
  if (changed) saveMeta(meta);
  if (t && t.ended_at !== undefined && meta.pending_follow_ups.length && !meta.stopped_at) {
    await drainQueue(meta.id);
    return findLocalMeta(meta.id) ?? meta;
  }
  return meta;
}

export function localStatus(meta: CodexLocalMeta): string {
  if (meta.archived) return "archived";
  const t = currentTurn(meta);
  if (isRunning(meta)) return "running";
  if (meta.stopped_at) return "stopped";
  if (!t) return meta.start_error ? "error" : "starting";
  const failure = eventsFailure(t.events_file);
  if (failure) return "error";
  if (t.exit_code !== undefined && t.exit_code !== null && t.exit_code !== 0) return "error";
  if (meta.pending_follow_ups.length) return "running";
  return "finished";
}

async function prepareCheckout(meta: { repo: string; branch?: string; base_sha?: string }, dir: string): Promise<{ workdir: string; branch: string; base_sha: string }> {
  const workdir = path.join(dir, "repo");
  const localSource = meta.repo.startsWith("/") && fs.existsSync(path.join(meta.repo, ".git")) ? meta.repo : null;
  const repo = meta.repo.replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
  if (!localSource && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("repo must look like owner/name.");
  for (const v of [meta.branch, meta.base_sha]) {
    if (v !== undefined && (!/^[A-Za-z0-9_./-]+$/.test(v) || v.startsWith("-"))) throw new Error("Invalid branch or base_sha: " + v);
  }
  // gh uses its own stored login for private repos; the token is not written into the checkout.
  let clone = localSource
    ? await run("git", ["clone", "-q", localSource, workdir], undefined, 300_000)
    : await run(GH_BIN, ["repo", "clone", repo, workdir, "--", "-q"], undefined, 300_000);
  if (clone.code !== 0) {
    fs.rmSync(workdir, { recursive: true, force: true });
    clone = await run("git", ["clone", "-q", "https://github.com/" + repo + ".git", workdir], undefined, 300_000);
  }
  if (clone.code !== 0) throw new Error("Could not clone " + repo + ": " + (clone.stderr || clone.stdout).trim().slice(0, 500));
  if (meta.branch) {
    const remote = await run("git", ["rev-parse", "--verify", "-q", "origin/" + meta.branch], workdir);
    if (remote.code === 0) {
      const co = await run("git", ["checkout", "-q", "-B", meta.branch, "origin/" + meta.branch], workdir);
      if (co.code !== 0) throw new Error("Could not check out " + meta.branch + ": " + co.stderr.trim());
    } else if (meta.base_sha) {
      const co = await run("git", ["checkout", "-q", "-b", meta.branch, meta.base_sha], workdir);
      if (co.code !== 0) throw new Error("Could not create " + meta.branch + " from " + meta.base_sha + ": " + co.stderr.trim());
    } else {
      const co = await run("git", ["checkout", "-q", "-b", meta.branch], workdir);
      if (co.code !== 0) throw new Error("Could not create branch " + meta.branch + ": " + co.stderr.trim());
    }
  } else if (meta.base_sha) {
    const co = await run("git", ["checkout", "-q", meta.base_sha], workdir);
    if (co.code !== 0) throw new Error("Could not check out " + meta.base_sha + ": " + co.stderr.trim());
  }
  const branch = (await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], workdir)).stdout.trim();
  const base = (await run("git", ["rev-parse", "HEAD"], workdir)).stdout.trim();
  return { workdir, branch, base_sha: base };
}

export async function startLocalCodex(input: {
  prompt: string;
  repo: string;
  branch?: string;
  base_sha?: string;
  model?: string;
  effort?: string;
  name?: string;
}): Promise<Record<string, unknown>> {
  const problem = validateCodexChoice(input.model, input.effort);
  if (problem) return { ok: false, engine: "codex", error: problem };
  const tmpId = "starting-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  const dir = path.join(CODEX_LOCAL_ROOT, tmpId);
  fs.mkdirSync(dir, { recursive: true });
  let checkout: { workdir: string; branch: string; base_sha: string };
  try {
    checkout = await prepareCheckout(input, dir);
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: false, engine: "codex", runtime: "local", error: (err as Error).message };
  }
  const now = new Date().toISOString();
  const meta: CodexLocalMeta = {
    id: tmpId, thread_id: null, runtime: "local", repo: input.repo, dir, workdir: checkout.workdir,
    branch: checkout.branch, base_sha: checkout.base_sha, model: input.model ?? null, effort: input.effort ?? null,
    title: input.name || input.prompt.slice(0, 120), created_at: now, updated_at: now, pending_follow_ups: [], turns: [],
  };
  saveMeta(meta);
  // Attachment branches published by the connector are fetched into the clone so the session can read them.
  for (const m of input.prompt.matchAll(/refs\/heads\/(connector-attachments\/[A-Za-z0-9._-]+)/g)) {
    await run("git", ["fetch", "-q", "origin", "refs/heads/" + m[1]], checkout.workdir, 120_000);
  }
  const turn = launchTurn(meta, "start", input.prompt);
  const deadline = Date.now() + 60_000;
  let threadId: string | null = null;
  while (Date.now() < deadline) {
    threadId = readThreadIdFromEvents(turn.events_file);
    if (threadId) break;
    if (turnExitedFor(turn)) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!threadId) {
    const stderr = fs.existsSync(turn.stderr_file) ? fs.readFileSync(turn.stderr_file, "utf8").trim().slice(-1500) : "";
    return { ok: false, engine: "codex", runtime: "local", error: "Codex did not start a thread. " + stderr, session_dir: dir };
  }
  // Keep the session directory where the sandbox was granted write access.
  // Renaming it would leave the running sandbox pointing at the old path (read-only).
  const fresh = readMetaFile(metaPath(dir)) ?? meta;
  fresh.thread_id = threadId;
  saveMeta(fresh);
  const moved = fresh;
  return {
    ok: true,
    engine: "codex",
    runtime: "local",
    runs_in_cloud: false,
    session_id: threadId,
    session_url: "codex-local://" + threadId,
    requested_model: moved.model,
    requested_effort: moved.effort,
    repo: moved.repo,
    branch: moved.branch,
    base_sha: moved.base_sha,
    workdir: moved.workdir,
    status: localStatus(moved),
    note: "Codex runs on this machine in an isolated clone with the requested model and effort. get_session confirms the model and effort actually used from the Codex session record. Changes stay in the local checkout; read them with get_session include_diff.",
  };
}

async function diffFor(meta: CodexLocalMeta): Promise<{ diff: string; files_changed: string[]; truncated: boolean }> {
  const tracked = await run("git", ["diff", meta.base_sha], meta.workdir);
  const untracked = (await run("git", ["ls-files", "--others", "--exclude-standard"], meta.workdir)).stdout.split("\n").filter(Boolean);
  let extra = "";
  for (const f of untracked.slice(0, 50)) {
    const d = await run("git", ["diff", "--no-index", "--", "/dev/null", f], meta.workdir);
    extra += d.stdout;
  }
  const names = (await run("git", ["diff", "--name-only", meta.base_sha], meta.workdir)).stdout.split("\n").filter(Boolean);
  const full = tracked.stdout + extra;
  return { diff: full.slice(0, 60_000), files_changed: [...names, ...untracked], truncated: full.length > 60_000 };
}

export async function getLocalCodex(id: string, opts: { include_diff?: boolean; include_conversation?: boolean; conversation_limit?: number }): Promise<Record<string, unknown>> {
  let meta = findLocalMeta(id);
  if (!meta) return { ok: false, engine: "codex", error: "Unknown local Codex session " + id };
  meta = await refreshLocal(meta);
  const rollout = readRollout(meta.thread_id);
  const status = localStatus(meta);
  const confirmed = rollout.turns.length ? rollout.turns[rollout.turns.length - 1] : null;
  const lastAssistant = [...rollout.messages].reverse().find((m) => m.role === "assistant") ?? null;
  const t = currentTurn(meta);
  const result: Record<string, unknown> = {
    ok: true,
    engine: "codex",
    runtime: "local",
    runs_in_cloud: false,
    session_id: meta.thread_id ?? meta.id,
    session_url: "codex-local://" + (meta.thread_id ?? meta.id),
    status,
    title: meta.title,
    repo: meta.repo,
    branch: meta.branch,
    base_sha: meta.base_sha,
    workdir: meta.workdir,
    requested_model: meta.model,
    requested_effort: meta.effort,
    confirmed_model: confirmed?.model ?? null,
    confirmed_effort: confirmed?.effort ?? null,
    confirmed_source: rollout.rollout_path ? "Codex session record turn_context (" + rollout.rollout_path + ")" : null,
    turns: meta.turns.map((x, i) => ({
      turn: x.turn, kind: x.kind, requested_model: x.model, requested_effort: x.effort,
      confirmed_model: rollout.turns[i]?.model ?? null, confirmed_effort: rollout.turns[i]?.effort ?? null,
      started_at: x.started_at, ended_at: x.ended_at ?? null, exit_code: x.exit_code ?? null,
    })),
    pending_follow_ups: meta.pending_follow_ups.length,
    last_message: lastAssistant?.text ?? null,
    errors: rollout.errors.slice(-5),
    stderr_tail: t && fs.existsSync(t.stderr_file) ? fs.readFileSync(t.stderr_file, "utf8").trim().split("\n").slice(-5).join("\n") : null,
  };
  if (status === "error" && t) result.failure = eventsFailure(t.events_file);
  if (opts.include_conversation) {
    const limit = Math.max(1, Math.min(200, opts.conversation_limit ?? 40));
    result.conversation = { supported: true, messages: rollout.messages.slice(-limit), total: rollout.messages.length };
  }
  if (opts.include_diff) {
    const d = await diffFor(meta);
    result.diff = d.diff;
    result.files_changed = d.files_changed;
    result.diff_truncated = d.truncated;
  }
  return result;
}

export async function sendLocalCodex(id: string, message: string): Promise<Record<string, unknown>> {
  let meta = findLocalMeta(id);
  if (!meta) return { ok: false, engine: "codex", error: "Unknown local Codex session " + id };
  meta = await refreshLocal(meta);
  if (meta.archived) return { ok: false, engine: "codex", session_id: meta.id, error: "Session is archived." };
  if (!meta.thread_id) return { ok: false, engine: "codex", session_id: meta.id, error: "Session has not started a thread yet." };
  if (meta.stopped_at) meta.stopped_at = undefined; // a follow-up resumes a stopped session
  if (isRunning(meta)) {
    meta.pending_follow_ups.push(message);
    saveMeta(meta);
    return {
      ok: true, supported: true, engine: "codex", runtime: "local", session_id: meta.thread_id, queued: true,
      pending_follow_ups: meta.pending_follow_ups.length,
      note: "The session is mid-turn. Codex cannot inject a message into a running non-interactive turn, so this follow-up is queued and starts automatically as the next turn (same model and effort) when the current turn ends.",
    };
  }
  saveMeta(meta);
  const rec = launchTurn(meta, "follow_up", message);
  return {
    ok: true, supported: true, engine: "codex", runtime: "local", session_id: meta.thread_id, queued: false,
    turn: rec.turn, requested_model: meta.model, requested_effort: meta.effort,
    note: "Follow-up started as a new turn on the same thread with the session's model and effort.",
  };
}

export async function stopLocalCodex(id: string): Promise<Record<string, unknown>> {
  let meta = findLocalMeta(id);
  if (!meta) return { ok: false, engine: "codex", error: "Unknown local Codex session " + id };
  const t = currentTurn(meta);
  const wasRunning = isRunning(meta);
  const dropped = meta.pending_follow_ups.length;
  meta.pending_follow_ups = [];
  if (wasRunning && t?.pid) {
    try { process.kill(-t.pid, "SIGTERM"); } catch { try { process.kill(t.pid, "SIGTERM"); } catch { /* gone */ } }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && pidAlive(t.pid)) await new Promise((r) => setTimeout(r, 200));
    if (pidAlive(t.pid)) {
      try { process.kill(-t.pid, "SIGKILL"); } catch { try { process.kill(t.pid, "SIGKILL"); } catch { /* gone */ } }
    }
    if (t.ended_at === undefined) { t.ended_at = new Date().toISOString(); t.exit_code = null; }
  }
  meta.stopped_at = new Date().toISOString();
  saveMeta(meta);
  return {
    ok: true, supported: true, engine: "codex", runtime: "local", session_id: meta.thread_id ?? meta.id,
    was_running: wasRunning, dropped_queued_follow_ups: dropped, status: "stopped",
    note: "Stopped the running Codex turn. Work already written to the checkout is kept. A later send_message resumes the same thread.",
  };
}

export async function setLocalCodexModel(id: string, model: string, effort?: string): Promise<Record<string, unknown>> {
  const meta = findLocalMeta(id);
  if (!meta) return { ok: false, engine: "codex", error: "Unknown local Codex session " + id };
  const nextEffort = effort ?? meta.effort ?? undefined;
  const problem = validateCodexChoice(model, nextEffort);
  if (problem) return { ok: false, engine: "codex", session_id: meta.id, error: problem };
  const previous = { model: meta.model, effort: meta.effort };
  meta.model = model;
  meta.effort = nextEffort ?? null;
  saveMeta(meta);
  return {
    ok: true, supported: true, engine: "codex", runtime: "local", session_id: meta.thread_id ?? meta.id,
    previous, model: meta.model, effort: meta.effort,
    applies: isRunning(meta) ? "from the next turn (the current turn keeps its settings)" : "from the next follow-up turn",
  };
}

export function archiveLocalCodex(id: string): Record<string, unknown> {
  const meta = findLocalMeta(id);
  if (!meta) return { ok: false, engine: "codex", error: "Unknown local Codex session " + id };
  if (isRunning(meta)) return { ok: false, engine: "codex", session_id: meta.id, error: "Stop the session before archiving it." };
  meta.archived = true;
  saveMeta(meta);
  return { ok: true, supported: true, engine: "codex", runtime: "local", session_id: meta.thread_id ?? meta.id, archived: true, workdir: meta.workdir };
}

export async function listLocalCodex(): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const m0 of listLocalMetas()) {
    const m = await refreshLocal(m0);
    out.push({
      engine: "codex", runtime: "local", id: m.thread_id ?? m.id, session_id: m.thread_id ?? m.id,
      session_url: "codex-local://" + (m.thread_id ?? m.id), title: m.title, status: localStatus(m),
      repo: m.repo, branch: m.branch, model: m.model, effort: m.effort, updated_at: m.updated_at,
    });
  }
  return out;
}
