import { runCli } from "./cli.ts";
import { ompBin, piBin } from "./config.ts";
import { ConnectorError } from "./errors.ts";
import { JsonlRpc, messageText, splitProviderModel, type RpcFrame } from "./rpc.ts";

export type PiEngine = "pi" | "omp";

const clients = new Map<string, JsonlRpc>();

export function piBinary(engine: PiEngine): string {
  return engine === "omp" ? ompBin : piBin;
}

export function piRpcArgs(engine: PiEngine, input: {
  sessionId: string;
  sessionDir: string;
  cwd: string;
  model?: string;
  provider?: string;
  thinking?: string;
  name?: string;
  legacy?: boolean;
}): string[] {
  let nativeId = input.sessionId;
  if (engine === "omp") {
    // Current omp versions require a lowercase UUID for --session-id.
    const match = /^omp([0-9a-f]{32})$/.exec(nativeId);
    if (match) {
      const h = match[1];
      nativeId = [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join("-");
    }
  }
  const args = ["--mode", "rpc", "--session-id", nativeId, "--session-dir", input.sessionDir];
  if (input.legacy) {
    // Each connector session has its own directory, so --continue only resumes that session.
    args.splice(2, 2, "--continue");
  }
  if (engine === "omp") {
    args.push("--no-ui", "--cwd", input.cwd, "--auto-approve");
  } else if (!input.legacy) {
    args.push("--approve");
  }
  if (input.provider) args.push("--provider", input.provider);
  if (input.model) args.push("--model", input.model);
  if (input.thinking) args.push("--thinking", input.thinking);
  if (input.name && !input.legacy) args.push("--name", input.name);
  return args;
}

export function rememberPiClient(sessionId: string, client: JsonlRpc) {
  clients.set(sessionId, client);
}

export function getPiClient(sessionId: string): JsonlRpc | undefined {
  return clients.get(sessionId);
}

type PiStart = Parameters<typeof piRpcArgs>[1];
const legacyCache = new Map<string, Promise<boolean>>();

function isLegacy(engine: PiEngine): Promise<boolean> {
  const bin = piBinary(engine);
  let cached = legacyCache.get(bin);
  if (!cached) {
    cached = runCli(bin, ["--help"], { timeoutMs: 10_000 }).then(result => {
      const help = result.stdout || result.stderr;
      return result.exitCode === 0 && help.includes("--session-dir") && !help.includes("--session-id");
    });
    legacyCache.set(bin, cached);
  }
  return cached;
}

export async function startPiClient(engine: PiEngine, input: PiStart): Promise<JsonlRpc> {
  const existing = clients.get(input.sessionId);
  if (existing && !existing.closed) return existing;
  const legacy = await isLegacy(engine);
  const concurrent = clients.get(input.sessionId);
  if (concurrent && !concurrent.closed) return concurrent;
  const client = new JsonlRpc(piBinary(engine), piRpcArgs(engine, { ...input, legacy }), input.cwd);
  rememberPiClient(input.sessionId, client);
  try {
    if (engine === "omp") await client.waitReady(15_000);
    const state = await client.request({ type: "get_state" }, 20_000);
    if (state.success === false) {
      throw new ConnectorError("CLI_FAILED", state.error || "The harness rejected get_state.");
    }
    if (legacy && input.name) {
      await client.request({ type: "set_session_name", name: input.name });
    }
    return client;
  } catch (error) {
    clients.delete(input.sessionId);
    await client.stop();
    throw error;
  }
}

export async function piPrompt(client: JsonlRpc, message: string, steer: boolean) {
  if (steer) {
    const state = await client.request({ type: "get_state" });
    const streaming = Boolean(state.data?.isStreaming);
    if (streaming) {
      const steered = await client.request({ type: "steer", message });
      if (steered.success === false) throw new ConnectorError("CLI_FAILED", steered.error || "Steer failed.");
      return { delivery: "steer" as const, response: steered };
    }
  }
  const prompted = await client.request({
    type: "prompt",
    message,
    ...(steer ? { streamingBehavior: "steer" } : {}),
  });
  if (prompted.success === false) {
    if (steer) {
      const retry = await client.request({ type: "prompt", message, streamingBehavior: "steer" });
      if (retry.success === false) throw new ConnectorError("CLI_FAILED", retry.error || "Follow-up failed.");
      return { delivery: "steer" as const, response: retry };
    }
    throw new ConnectorError("CLI_FAILED", prompted.error || "Prompt failed.");
  }
  return { delivery: "prompt" as const, response: prompted };
}

export async function piAbort(client: JsonlRpc) {
  const result = await client.request({ type: "abort" }, 20_000);
  if (result.success === false) throw new ConnectorError("CLI_FAILED", result.error || "Abort failed.");
  return result;
}

export async function piSetModel(client: JsonlRpc, model: string, thinking?: string) {
  const parsed = splitProviderModel(model);
  const changed = await client.request({ type: "set_model", provider: parsed.provider, modelId: parsed.modelId });
  if (changed.success === false) throw new ConnectorError("CLI_FAILED", changed.error || "Model change failed.");
  if (thinking) {
    const effort = await client.request({ type: "set_thinking_level", level: thinking });
    if (effort.success === false) throw new ConnectorError("CLI_FAILED", effort.error || "Thinking change failed.");
  }
  return changed;
}

export async function piState(client: JsonlRpc): Promise<RpcFrame> {
  return client.request({ type: "get_state" });
}

export async function piMessages(client: JsonlRpc, limit: number) {
  const result = await client.request({ type: "get_messages" }, 30_000);
  if (result.success === false) throw new ConnectorError("CLI_FAILED", result.error || "Could not read messages.");
  const messages = Array.isArray(result.data?.messages) ? result.data!.messages as Record<string, unknown>[] : [];
  return messages.slice(-Math.max(1, limit)).map((message, index) => ({
    id: String(message.id ?? index),
    role: String(message.role ?? "assistant"),
    text: messageText(message),
  }));
}

export async function stopPiClient(sessionId: string) {
  const client = clients.get(sessionId);
  clients.delete(sessionId);
  if (!client) return;
  try { await piAbort(client); } catch { /* process may already be idle or gone */ }
  await client.stop();
}

function parseModels(stdout: string): string[] {
  const lines = stdout.split("\n").map(line => line.trim()).filter(Boolean);
  const header = lines.findIndex(line => /^provider\s+model\b/i.test(line));
  if (header >= 0) {
    const models: string[] = [];
    for (const line of lines.slice(header + 1)) {
      const fields = line.split(/\s+/);
      if (fields.length >= 2) models.push(fields[0] + "/" + fields[1]);
    }
    return models;
  }
  if (/No models available/i.test(stdout)) return [];
  return lines.filter(line => /^[A-Za-z0-9_.-]+\/\S+$/.test(line));
}

export async function piEngineStatus(engine: PiEngine) {
  const bin = piBinary(engine);
  const version = await runCli(bin, ["--version"], { timeoutMs: 10_000, readOnly: true });
  const models = await runCli(bin, engine === "omp" ? ["models", "--json"] : ["--list-models"], { timeoutMs: 15_000, readOnly: true });
  let listed: string[] = [];
  let loggedIn = false;
  let detail: Record<string, unknown> | string | string[] | null = null;

  if (engine === "omp") {
    try {
      const parsed = JSON.parse(models.stdout) as { models?: { provider?: string; id?: string; selector?: string }[] };
      if (models.exitCode === 0 && Array.isArray(parsed.models)) {
        listed = parsed.models.flatMap(m => {
          const name = m.selector || (m.provider && m.id ? m.provider + "/" + m.id : "");
          return name ? [name] : [];
        });
      }
      loggedIn = listed.length > 0;
      detail = listed.slice(0, 8);
    } catch {
      detail = (models.stderr || models.stdout).trim().slice(0, 300) || null;
    }
  } else {
    listed = models.exitCode === 0 ? parseModels(models.stdout || models.stderr) : [];
    const providers = [...new Set(listed.map(model => splitProviderModel(model).provider))];
    if (providers.length === 0) {
      const auth = await runCli(bin, ["auth", "check", "--provider", "anthropic", "--json"], { timeoutMs: 15_000, readOnly: true });
      try {
        const parsed = JSON.parse(auth.stdout) as { status?: string };
        loggedIn = parsed.status === "ready";
        detail = parsed;
      } catch {
        detail = (auth.stdout || auth.stderr).trim().slice(0, 300) || null;
      }
    } else {
      for (const provider of providers) {
        const auth = await runCli(bin, ["auth", "check", "--provider", provider, "--json"], { timeoutMs: 15_000, readOnly: true });
        try {
          const parsed = JSON.parse(auth.stdout) as { status?: string };
          detail = parsed;
          loggedIn = parsed.status === "ready";
        } catch {
          const message = (auth.stdout || auth.stderr).trim();
          if (isLegacyAuthError(message)) {
            // Older pi releases have no auth command; their model list contains available models.
            loggedIn = listed.length > 0;
            detail = { providers, source: "available_models" };
            break;
          }
          detail = message.slice(0, 300) || null;
          loggedIn = false;
        }
        if (loggedIn) break;
      }
    }
  }
  return {
    version: version.stdout.trim() || (version.exitCode === 0 ? version.stderr.trim() : "") || "unknown",
    installed: version.exitCode === 0,
    auth: { loggedIn, detail },
    models: listed.slice(0, 20),
  };
}

function isLegacyAuthError(message: string) {
  return /unknown (?:option|command|flag)|unexpected argument|unrecognized/i.test(message);
}
