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
}): string[] {
  const args = ["--mode", "rpc", "--session-id", input.sessionId, "--session-dir", input.sessionDir];
  if (engine === "omp") {
    args.push("--no-ui", "--cwd", input.cwd, "--auto-approve");
  } else {
    args.push("--approve");
  }
  if (input.provider) args.push("--provider", input.provider);
  if (input.model) args.push("--model", input.model);
  if (input.thinking) args.push("--thinking", input.thinking);
  if (input.name) args.push("--name", input.name);
  return args;
}

export function rememberPiClient(sessionId: string, client: JsonlRpc) {
  clients.set(sessionId, client);
}

export function getPiClient(sessionId: string): JsonlRpc | undefined {
  return clients.get(sessionId);
}

export async function startPiClient(engine: PiEngine, input: {
  sessionId: string;
  sessionDir: string;
  cwd: string;
  model?: string;
  provider?: string;
  thinking?: string;
  name?: string;
}): Promise<JsonlRpc> {
  const existing = clients.get(input.sessionId);
  if (existing && !existing.closed) return existing;
  const client = new JsonlRpc(piBinary(engine), piRpcArgs(engine, input), input.cwd);
  rememberPiClient(input.sessionId, client);
  if (engine === "omp") await client.waitReady(15_000);
  const state = await client.request({ type: "get_state" }, 20_000);
  if (state.success === false) {
    throw new ConnectorError("CLI_FAILED", state.error || "The harness rejected get_state.");
  }
  return client;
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

export async function piEngineStatus(engine: PiEngine) {
  const bin = piBinary(engine);
  const version = await runCli(bin, ["--version"], { timeoutMs: 10_000, readOnly: true });
  const models = await runCli(bin, ["--list-models"], { timeoutMs: 15_000, readOnly: true });
  const listed = models.stdout.split("\n").map(line => line.trim()).filter(Boolean);
  const auth = engine === "pi"
    ? await runCli(bin, ["auth", "check", "--provider", "anthropic", "--json"], { timeoutMs: 15_000, readOnly: true })
    : models;
  let loggedIn = listed.length > 0 && !/No models available/i.test(models.stdout);
  let detail: Record<string, unknown> | string | string[] | null = listed.slice(0, 8);
  if (engine === "pi") {
    try {
      const parsed = JSON.parse(auth.stdout) as { status?: string; provider?: string; reason?: string };
      loggedIn = parsed.status === "ready";
      detail = parsed;
    } catch {
      loggedIn = auth.exitCode === 0;
      detail = (auth.stdout || auth.stderr).trim().slice(0, 300) || null;
    }
  }
  return {
    version: version.stdout.trim() || "unknown",
    installed: version.exitCode === 0,
    auth: { loggedIn, detail },
    models: listed.filter(line => !/No models available/i.test(line)).slice(0, 20),
  };
}
