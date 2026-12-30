import { createHash } from "node:crypto";
import { ConnectorError } from "./errors.ts";

export const GROK_API_BASE = (process.env.CURSOR_API_BASE || "https://api.cursor.com").replace(/\/$/, "");

export function grokApiKey(): string {
  return (process.env.CURSOR_API_KEY || "").trim();
}

export function grokEnabled(): boolean {
  return grokApiKey().length > 0;
}

export function requireGrok(): void {
  if (!grokEnabled()) {
    throw new ConnectorError(
      "ENGINE_DISABLED",
      "Grok Build is disabled. Set CURSOR_API_KEY to a Cloud Agents API key, then retry.",
    );
  }
}

export function grokSessionUrl(sessionId: string): string {
  if (sessionId.startsWith("http://") || sessionId.startsWith("https://")) return sessionId;
  return "https://cursor.com/agents/" + sessionId;
}

export function extractGrokSessionId(raw: string): string | null {
  const value = raw.trim();
  const fromUrl = value.match(
    /(?:https?:\/\/(?:www\.)?cursor\.com\/agents(?:\/|\?id=)|(?:^|[^\w-]))(bc[-_][A-Za-z0-9_-]{6,})/i,
  );
  if (fromUrl) return fromUrl[1];
  const bare = value.match(/^(bc[-_][A-Za-z0-9_-]{6,})$/i);
  return bare ? bare[1] : null;
}

export function grokAgentIdFromKey(key: string): string {
  const hash = createHash("sha256").update("grok-start:" + key).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return "bc-" + [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}

export type ConnectorStatus =
  | "pending"
  | "running"
  | "finished"
  | "error"
  | "cancelled"
  | "archived"
  | "unknown";

export function mapGrokStatus(agentStatus?: string | null, runStatus?: string | null): ConnectorStatus {
  const agent = (agentStatus || "").toUpperCase();
  const run = (runStatus || "").toUpperCase();
  if (agent === "ARCHIVED") return "archived";
  switch (run) {
    case "CREATING":
      return "pending";
    case "RUNNING":
    case "WAITING_FOR_BACKGROUND_WORK":
      return "running";
    case "FINISHED":
      return "finished";
    case "ERROR":
    case "EXPIRED":
      return "error";
    case "CANCELLED":
      return "cancelled";
    default:
      break;
  }
  if (agent === "ACTIVE") return "running";
  if (agent === "IDLE") return "finished";
  return "unknown";
}

export function grokTerminal(status: string): boolean {
  return ["finished", "error", "cancelled", "archived"].includes(status.toLowerCase());
}

interface GrokErrorBody {
  error?: string | { code?: string; message?: string };
  message?: string;
  code?: string;
}

function grokError(status: number, body: GrokErrorBody, retryAfter?: string | null): ConnectorError {
  const nested = typeof body.error === "object" && body.error ? body.error : undefined;
  const codeHint = String(nested?.code || body.code || (typeof body.error === "string" ? body.error : "") || "");
  const detail = String(nested?.message || body.message || codeHint || "").trim();
  if (status === 401) {
    return new ConnectorError("AUTH_FAILED", "Grok Build rejected the API key. Check CURSOR_API_KEY and retry.", { status });
  }
  if (status === 403) {
    return new ConnectorError(
      "REPO_INACCESSIBLE",
      "Grok Build denied access. Confirm the API key can use Cloud Agents and that the repository is connected." +
        (detail ? " " + detail : ""),
      { status, provider_code: codeHint || undefined },
    );
  }
  if (status === 404) {
    return new ConnectorError(
      "SESSION_NOT_FOUND",
      "Grok Build could not find that agent. Check the session ID or URL.",
      { status },
    );
  }
  if (status === 409) {
    return new ConnectorError(
      codeHint.includes("busy") ? "AGENT_BUSY" : "CONFLICT",
      detail || "Grok Build reported a conflict. Wait for the current run to finish, or send a steer.",
      { status, provider_code: codeHint || undefined },
      codeHint.includes("busy"),
    );
  }
  if (status === 429) {
    return new ConnectorError(
      "RATE_LIMITED",
      "Grok Build rate-limited this request. Wait and retry." + (retryAfter ? " Retry-After: " + retryAfter + "." : ""),
      { status, retry_after: retryAfter || undefined },
      true,
    );
  }
  if (status === 400) {
    const repo = /repo|repository|github|not accessible|not found/i.test(detail + codeHint);
    return new ConnectorError(
      repo ? "REPO_INACCESSIBLE" : "INVALID_ARGUMENT",
      repo
        ? "Grok Build could not use that repository. Confirm the owner/name, that the repo is connected, and that the API key can access it."
        : (detail || "Grok Build rejected the request. Check the prompt, model, branch and repository."),
      { status, provider_code: codeHint || undefined },
    );
  }
  return new ConnectorError(
    status >= 500 ? "PROVIDER_UNAVAILABLE" : "PROVIDER_FAILED",
    "Grok Build request failed (" + status + ")." + (detail ? " " + detail : " Retry after checking the API key and repository access."),
    { status },
    status >= 500 || status === 429,
  );
}

export async function grokRequest<T>(
  method: string,
  path: string,
  options: { body?: unknown; query?: Record<string, string | number | boolean | undefined>; timeoutMs?: number; readOnly?: boolean } = {},
): Promise<T> {
  requireGrok();
  const url = new URL(GROK_API_BASE + path);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const timeoutMs = options.timeoutMs ?? (options.readOnly ? 30_000 : 60_000);
  const attempt = async (): Promise<T> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method,
        headers: {
          authorization: "Bearer " + grokApiKey(),
          accept: "application/json",
          ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
      const text = await response.text();
      let parsed: unknown = null;
      if (text) {
        try { parsed = JSON.parse(text); } catch { parsed = { message: text.slice(0, 500) }; }
      }
      if (!response.ok) throw grokError(response.status, (parsed || {}) as GrokErrorBody, response.headers.get("retry-after"));
      return (parsed ?? {}) as T;
    } catch (error) {
      if (error instanceof ConnectorError) throw error;
      if ((error as { name?: string }).name === "AbortError") {
        throw new ConnectorError("PROVIDER_TIMEOUT", "Grok Build request timed out. Check the dashboard before retrying a start.", {}, true);
      }
      throw new ConnectorError("PROVIDER_UNAVAILABLE", "Could not reach the Grok Build API. Check network access to api.cursor.com.", {}, true);
    } finally {
      clearTimeout(timer);
    }
  };

  if (!options.readOnly) return attempt();
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      return await attempt();
    } catch (error) {
      last = error;
      if (!(error instanceof ConnectorError) || !error.retryable || i === 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 400 * 2 ** i));
    }
  }
  throw last;
}

export interface GrokImage {
  data?: string;
  mimeType?: string;
  url?: string;
}

export interface GrokAgent {
  id: string;
  name?: string;
  status?: string;
  url?: string;
  createdAt?: string;
  updatedAt?: string;
  latestRunId?: string;
  repos?: { url?: string; startingRef?: string; prUrl?: string }[];
  autoCreatePR?: boolean;
  workOnCurrentBranch?: boolean;
}

export interface GrokRun {
  id: string;
  agentId?: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  durationMs?: number;
  result?: string;
  git?: { branches?: { repoUrl?: string; branch?: string; prUrl?: string }[] };
}

export interface GrokConversationMessage {
  id?: string;
  type?: string;
  text?: string;
}
