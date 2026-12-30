import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { ConnectorError } from "./errors.ts";

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function childEnv() {
  const env = { ...process.env };
  for (const key of ["WEBHOOK_SECRET", "WEBHOOK_URL", "MCP_AUTH_TOKEN", "MCP_TOKEN_FILE",
    "CURSOR_API_KEY", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[key];
  return { ...env, NO_COLOR: "1", FORCE_COLOR: "0", GIT_TERMINAL_PROMPT: "0" };
}

export function killGroup(pid?: number) {
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ }
}

export function backoff(attempt: number) {
  return Math.round(Math.min(300_000, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5));
}

export async function retryRead<T>(fn: () => Promise<T>, transient: (result: T) => boolean) {
  let result = await fn();
  for (let i = 0; i < 2 && transient(result); i++) {
    await sleep(backoff(i));
    result = await fn();
  }
  return result;
}

function once(bin: string, args: string[], cwd?: string, timeoutMs = 30_000): Promise<CliResult> {
  return new Promise(resolve => {
    const child = spawn(bin, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: childEnv() });
    let stdout = "", stderr = "", done = false;
    const finish = (exitCode: number, reason?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (reason) {
        killGroup(child.pid);
        child.stdout.destroy();
        child.stderr.destroy();
      }
      resolve({ exitCode, stdout, stderr: reason || stderr });
    };
    const timer = setTimeout(() => finish(124, "CLI timeout"), timeoutMs);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", chunk => {
        if (stream === child.stdout) stdout += chunk;
        else stderr += chunk;
        if (stdout.length + stderr.length > 8 * 1024 * 1024) finish(1, "CLI output too large");
      });
    }
    child.on("error", () => finish(127, "CLI unavailable"));
    child.on("close", code => finish(code ?? 1));
  });
}

export function transientFailure(r: CliResult) {
  return r.exitCode === 124 || (r.exitCode !== 0 &&
    /time[ -]?out|timed out|temporar|ECONNRESET|ETIMEDOUT|EAI_AGAIN|connection (?:reset|refused)|network|\b(429|50[0234])\b/i.test(r.stderr + r.stdout));
}

export function runCli(bin: string, args: string[], options: { cwd?: string; timeoutMs?: number; readOnly?: boolean } = {}) {
  const run = () => once(bin, args, options.cwd, options.timeoutMs);
  return options.readOnly ? retryRead(run, transientFailure) : run();
}

export function cliError(operation: string, result: CliResult, readOnly = false) {
  const code = result.exitCode === 124 ? "CLI_TIMEOUT" : result.exitCode === 127 ? "CLI_UNAVAILABLE" : "CLI_FAILED";
  return new ConnectorError(code, operation + " failed. Check CLI installation, access and authentication." +
    (readOnly ? "" : " Check the remote result before retrying."), { exit_code: result.exitCode }, readOnly && transientFailure(result));
}
