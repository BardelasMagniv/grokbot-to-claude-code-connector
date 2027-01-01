import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { z } from "zod";
import { ConnectorError } from "./errors.ts";
import type { CloudEngine, Engine } from "./types.ts";

export const name = "grokbot-to-claude-code-connector";
export const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;
const env = process.env;
function integer(key: string, fallback: number, min = 1, max = 2_147_483_647) {
  const value = Number(env[key] || fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("Invalid " + key);
  return value;
}

export const stateDir = path.resolve(env.STATE_DIR || path.join(os.homedir(), ".config", name));
export const claudeBin = env.CLAUDE_BIN || "claude";
export const claudePermissionModeSchema = z.enum(["auto", "acceptEdits", "default", "dontAsk", "plan"]);
export function parseClaudePermissionMode(value?: string) {
  const parsed = claudePermissionModeSchema.safeParse(value || "auto");
  if (!parsed.success) {
    throw new Error("Invalid CLAUDE_PERMISSION_MODE. Use auto, acceptEdits, default, dontAsk, or plan.");
  }
  return parsed.data;
}
export const claudePermissionMode = parseClaudePermissionMode(env.CLAUDE_PERMISSION_MODE);
export const codexBin = env.CODEX_BIN || "codex";
export const opencodeBin = env.OPENCODE_BIN || "opencode";
export const piBin = env.PI_BIN || "pi";
export const ompBin = env.OMP_BIN || "omp";
export const opencodeAuto = (env.OPENCODE_AUTO ?? "true").toLowerCase() !== "false";
export const opencodeAgent = env.OPENCODE_AGENT || undefined;
export const pollMs = integer("POLL_INTERVAL_MS", 180000, 0);
export const idleMinutes = integer("CLAUDE_IDLE_ATTENTION_MIN", 10);
export const maxBytes = integer("MAX_ATTACHMENT_MB", 10, 1, 100) * 1024 * 1024;
export const attachmentMode = z.enum(["off", "url", "git"]).parse(env.ATTACHMENT_MODE || "url");
function directories(key: string) {
  const dirs = (env[key] || "").split(path.delimiter).filter(Boolean);
  if (dirs.some(dir => !path.isAbsolute(dir))) throw new Error(key + " requires absolute paths.");
  return dirs;
}
export const allowedDirs = directories("ATTACHMENT_ALLOWED_DIRS");
export const checkoutDirs = directories("CHECKOUT_ALLOWED_DIRS");

export function repository(value = env.DEFAULT_REPO): string {
  if (!value?.trim()) throw new ConnectorError("REPO_REQUIRED", "Pass repo as owner/name or set DEFAULT_REPO.");
  const repo = value.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\.git$/, "");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new ConnectorError("INVALID_REPO", "Expected a GitHub repository in owner/name format.");
  }
  return repo;
}

export function allowedPath(value: string, roots: string[]): string {
  if (path.isAbsolute(value) && !value.split(/[\\/]/).includes("..")) {
    try {
      const real = fs.realpathSync(value);
      if (roots.some(root => {
        if (!fs.existsSync(root)) return false;
        const rel = path.relative(fs.realpathSync(root), real);
        return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
      })) return real;
    } catch { /* Avoid disclosing which paths exist. */ }
  }
  throw new ConnectorError("PATH_DENIED", "Use an existing absolute path under a configured allowed directory.");
}

export function httpConfig() {
  const host = env.MCP_HOST || "127.0.0.1";
  const port = integer("MCP_PORT", 3917, 1, 65535);
  const token = (env.MCP_AUTH_TOKEN || (env.MCP_TOKEN_FILE ? fs.readFileSync(env.MCP_TOKEN_FILE, "utf8") : "")).trim();
  if (!token && (env.MCP_TOKEN_FILE || env.MCP_AUTH_TOKEN || !["127.0.0.1", "::1", "localhost"].includes(host))) {
    throw new Error("HTTP requires a nonempty MCP_AUTH_TOKEN or MCP_TOKEN_FILE for non-loopback bindings or when auth is configured.");
  }
  return { host, port, token };
}

const engine = z.enum(["claude", "codex", "grok", "opencode", "pi", "omp"]);
const split = (value: string) => value.split(",").map(s => s.trim()).filter(Boolean);
export const policy = {
  order: z.array(engine).min(2).max(6).refine(a => new Set(a).size === a.length)
    .parse(split(env.ENGINE_ORDER || "claude,codex")),
  fallback: z.array(z.enum(["unavailable", "exhausted", "quota_low"])).parse(
    split(env.ENGINE_FALLBACK ?? "unavailable,exhausted,quota_low")),
  low: integer("QUOTA_LOW_PCT", 10, 0, 100),
  simple: env.SIMPLE_TASK_ENGINE ? engine.parse(env.SIMPLE_TASK_ENGINE) : undefined,
};

export function selectEngine(input: {
  simple_task?: boolean;
  claude_available?: boolean; codex_available?: boolean; grok_available?: boolean;
  opencode_available?: boolean; pi_available?: boolean; omp_available?: boolean;
  claude_exhausted?: boolean; codex_exhausted?: boolean; grok_exhausted?: boolean;
  opencode_exhausted?: boolean; pi_exhausted?: boolean; omp_exhausted?: boolean;
  claude_remaining_pct?: number; codex_remaining_pct?: number; grok_remaining_pct?: number;
  opencode_remaining_pct?: number; pi_remaining_pct?: number; omp_remaining_pct?: number;
}, rules = policy) {
  const prefer = input.simple_task && rules.simple;
  const order = prefer ? [prefer, ...rules.order.filter(e => e !== prefer)] : rules.order;
  const skipped: Partial<Record<Engine, string>> = {};
  for (const e of order) {
    const remaining = input[`${e}_remaining_pct` as keyof typeof input] as number | undefined;
    const flags = {
      unavailable: input[`${e}_available` as keyof typeof input] === false,
      exhausted: input[`${e}_exhausted` as keyof typeof input] === true || remaining === 0,
      quota_low: remaining !== undefined && remaining <= rules.low,
    };
    const reason = rules.fallback.find(key => flags[key]);
    if (reason) skipped[e] = reason;
    else return { recommended_engine: e, priority_order: order, skipped, silent_switch_allowed: false };
  }
  throw new ConnectorError("NO_ENGINE", "No engine meets the configured policy.", { skipped });
}
