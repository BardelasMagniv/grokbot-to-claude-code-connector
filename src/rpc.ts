import { spawn, type ChildProcess } from "node:child_process";
import { childEnv, killGroup } from "./cli.ts";
import { ConnectorError } from "./errors.ts";

export interface RpcFrame {
  type?: string;
  id?: string;
  command?: string;
  success?: boolean;
  error?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export class JsonlRpc {
  readonly child: ChildProcess;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<string, {
    resolve: (frame: RpcFrame) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  private readyWaiters: Array<(frame: RpcFrame) => void> = [];
  ready: RpcFrame | null = null;
  lastEvent: RpcFrame | null = null;
  closed = false;
  stderr = "";

  constructor(bin: string, args: string[], cwd: string) {
    this.child = spawn(bin, args, {
      cwd, detached: true, stdio: ["pipe", "pipe", "pipe"], env: childEnv(),
    });
    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", chunk => this.push(String(chunk)));
    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-1500);
    });
    this.child.stdin?.on("error", () => { /* process exit is reported by close */ });
    this.child.on("error", () => this.failAll("CLI unavailable"));
    this.child.on("close", () => {
      this.closed = true;
      this.failAll("RPC process exited" + this.diagnostic());
    });
  }

  private diagnostic() {
    const detail = this.stderr.trim();
    return detail ? ": " + detail : "";
  }

  private push(chunk: string) {
    this.buffer += chunk;
    while (true) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) break;
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      let frame: RpcFrame;
      try { frame = JSON.parse(line) as RpcFrame; }
      catch { continue; }
      this.lastEvent = frame;
      if (frame.type === "ready") {
        this.ready = frame;
        for (const waiter of this.readyWaiters) waiter(frame);
        this.readyWaiters = [];
      }
      if (frame.type === "response" && frame.id && this.pending.has(frame.id)) {
        const waiter = this.pending.get(frame.id)!;
        this.pending.delete(frame.id);
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      }
    }
  }

  private failAll(message: string) {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new ConnectorError("CLI_FAILED", message));
    }
    this.pending.clear();
  }

  waitReady(timeoutMs: number): Promise<RpcFrame | null> {
    if (this.ready) return Promise.resolve(this.ready);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(this.ready), timeoutMs);
      this.readyWaiters.push(frame => {
        clearTimeout(timer);
        resolve(frame);
      });
      this.child.once("close", () => {
        clearTimeout(timer);
        reject(new ConnectorError("CLI_FAILED", "RPC process exited before it became ready." + this.diagnostic()));
      });
    });
  }

  request(command: Record<string, unknown>, timeoutMs = 30_000): Promise<RpcFrame> {
    if (this.closed || !this.child.stdin) {
      return Promise.reject(new ConnectorError("SESSION_NOT_FOUND", "The local harness process is not running."));
    }
    const id = "req-" + this.nextId++;
    const payload = { id, ...command };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ConnectorError("CLI_TIMEOUT", "RPC command timed out.", { command: command.type }, true));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin!.write(JSON.stringify(payload) + "\n");
    });
  }

  async stop() {
    try { this.child.stdin?.end(); } catch { /* already closed */ }
    killGroup(this.child.pid);
    this.closed = true;
  }
}

export function splitProviderModel(model: string): { provider: string; modelId: string } {
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0) return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
  return { provider: "anthropic", modelId: trimmed };
}

export function messageText(message: Record<string, unknown>): string {
  if (typeof message.text === "string") return message.text;
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map(part => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part) return String((part as { text?: unknown }).text ?? "");
      return "";
    }).filter(Boolean).join("\n");
  }
  return "";
}
