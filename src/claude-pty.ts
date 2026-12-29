import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { childEnv, killGroup, type CliResult } from "./cli.ts";

export function stripAnsi(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, (seq) => {
      // Cursor positioning and forward movement can separate rendered words.
      if (/[ABCDEFGHK]$/.test(seq) && !seq.endsWith("K")) return "\n";
      return "";
    })
    .replace(/\x1b[()][0-9A-Za-z]/g, "")
    .replace(/\x1b[=>78]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
}

export function findClaudeCloudUrl(raw: string): { id: string; url: string } | null {
  const clean = stripAnsi(raw);
  const m = clean.match(/https:\/\/claude\.ai\/code\/((?:session|cse)_[A-Za-z0-9_-]{8,})/);
  if (m) return { id: m[1], url: "https://claude.ai/code/" + m[1] };
  // OSC 8 hyperlinks store the URL inside the escape sequence.
  const link = raw.match(/\x1b\]8;[^;\x07\x1b]*;https:\/\/claude\.ai\/code\/((?:session|cse)_[A-Za-z0-9_-]{8,})/);
  if (link) return { id: link[1], url: "https://claude.ai/code/" + link[1] };
  return null;
}

function shellQuote(value: string): string {
  if (value.includes("\0")) throw new Error("CLI arguments cannot contain NUL bytes.");
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function descendants(root: number): number[] {
  const parents = new Map<number, number>();
  try {
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = fs.readFileSync("/proc/" + name + "/stat", "utf8");
        const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        parents.set(Number(name), Number(rest[1]));
      } catch {
        // Process exited while reading.
      }
    }
  } catch {
    // /proc is unavailable.
  }
  const found = [root];
  for (let i = 0; i < found.length; i++) {
    for (const [pid, parent] of parents) {
      if (parent === found[i] && !found.includes(pid)) found.push(pid);
    }
  }
  return found;
}

export function runClaudeCloudPty(
  bin: string,
  args: string[],
  options: { picker?: boolean; cwd?: string; timeoutMs?: number; graceMs?: number; trustEmptyStub?: boolean; trustWorkingDir?: boolean; allowLocalUpload?: boolean } = {},
): Promise<CliResult> {
  return new Promise((resolve) => {
    let command: string;
    try {
      command =
        "stty cols 500 rows 50 2>/dev/null; exec " +
        [bin, ...args].map(shellQuote).join(" ");
    } catch (err) {
      resolve({ exitCode: 1, stdout: "", stderr: String(err) });
      return;
    }

    // Keep stdin open without sending input: closing it can end the PTY session.
    const child = spawn("/usr/bin/script", ["-qfec", command, "/dev/null"], {
      cwd: options.cwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...childEnv(),
        SHELL: "/bin/bash",
        TERM: "xterm-256color",
        COLUMNS: "500",
        LINES: "50",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
      },
    });

    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    let out = "";
    let err = "";
    let done = false;
    let stopping = false;
    let note = "";
    let grace: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let finalTimer: NodeJS.Timeout | undefined;
    let killed: number[] = [];
    let trustState: "none" | "waiting" | "moved" | "accepted" = "none";
    let trustOffset = 0;
    const trustTimers: NodeJS.Timeout[] = [];
    let uploadState: "none" | "waiting" | "moved" | "accepted" = "none";
    let uploadOffset = 0;
    const uploadTimers: NodeJS.Timeout[] = [];

    const signal = (sig: NodeJS.Signals) => {
      if (sig === "SIGKILL") killGroup(child.pid);
      for (const pid of [...killed].reverse()) {
        try {
          process.kill(pid, sig);
        } catch {
          // Already exited.
        }
      }
    };

    const finish = (code: number) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      if (grace) clearTimeout(grace);
      if (killTimer) clearTimeout(killTimer);
      if (finalTimer) clearTimeout(finalTimer);
      for (const timer of trustTimers) clearTimeout(timer);
      for (const timer of uploadTimers) clearTimeout(timer);
      if (stopping) signal("SIGKILL");
      out += outDecoder.end();
      err += errDecoder.end();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();

      resolve({
        exitCode: note.startsWith("Timed out") ? 124 : code,
        stdout: stripAnsi(out) + "\n" + (findClaudeCloudUrl(out)?.url ?? ""),
        stderr: [stripAnsi(err).trim(), note].filter(Boolean).join("\n"),
      });
    };

    const stop = (message: string) => {
      if (done || stopping) return;
      stopping = true;
      note = message;
      if (child.pid) killed = descendants(child.pid);
      signal("SIGTERM");
      killTimer = setTimeout(() => signal("SIGKILL"), 1000);
      finalTimer = setTimeout(() => finish(1), 2000);
    };

    const timeoutMs = options.timeoutMs ?? 90_000;
    const timeout = setTimeout(() => {
      stop(
        findClaudeCloudUrl(out + err)
          ? ""
          : "Timed out after " + timeoutMs +
              " ms waiting for Claude Code cloud. The local CLI was stopped. " +
              "Check https://claude.ai/code before retrying, because a cloud session may already exist.",
      );
    }, timeoutMs);

    const inspect = () => {
      if (done || stopping) return;
      if (out.length + err.length > 8 * 1024 * 1024) {
        stop("Claude Code cloud CLI output exceeded the size limit.");
        return;
      }
      if (options.picker) {
        const screen = stripAnsi(out + err);
        if (!grace && /↑\/↓ to navigate|trust this folder|No sessions found/i.test(screen)) {
          grace = setTimeout(() => stop(""), 150);
        }
        return;
      }
      const found = findClaudeCloudUrl(out + "\n" + err);
      if (found) {
        if (!grace) grace = setTimeout(() => stop(""), options.graceMs ?? 3000);
        return;
      }
      const clean = stripAnsi(out + "\n" + err);
      if (clean.includes("Upload this repository to Anthropic?")) {
        if (options.allowLocalUpload === true) {
          if (uploadState === "none" && clean.includes("Yes, upload it") && clean.includes("enter to confirm")) {
            uploadState = "waiting";
            uploadTimers.push(setTimeout(() => {
              if (done || stopping) return;
              const current = stripAnsi(out + "\n" + err);
              uploadOffset = current.length;
              if (/❯\s*Yes, upload it/.test(current)) {
                uploadState = "accepted";
                child.stdin.write("\r");
              } else if (/❯\s*No, don't start the session/.test(current)) {
                uploadState = "moved";
                child.stdin.write("\x1b[B");
              } else {
                stop("Unrecognized repository upload dialog; no upload decision was made.");
              }
            }, 500));
          } else if (uploadState === "moved") {
            const latest = clean.slice(uploadOffset);
            if (latest.includes("❯")) {
              uploadState = "accepted";
              uploadTimers.push(setTimeout(() => {
                if (!done && !stopping) child.stdin.write("\r");
              }, 250));
            }
          }
          return;
        }
        stop("Claude Code asked to upload the local repository because it could not start from GitHub. The upload was not approved and no cloud session was started.");
        return;
      }
      if (/Do you trust|trust this folder|trust the files|Is this a project you created|Accessing workspace:/i.test(clean)) {
        let emptyStub = false;
        try {
          emptyStub = options.trustEmptyStub === true && !!options.cwd &&
            fs.readdirSync(options.cwd).every((name) => name === ".git") &&
            !fs.lstatSync(path.join(options.cwd, ".git")).isSymbolicLink();
        } catch {
          emptyStub = false;
        }
        const canAutoTrust = emptyStub || options.trustWorkingDir === true;
        if (canAutoTrust) {
          if (trustState === "none" && clean.includes("Yes, I trust this folder") && clean.includes("enter to confirm")) {
            trustState = "waiting";
            trustTimers.push(setTimeout(() => {
              if (done || stopping) return;
              const current = stripAnsi(out + "\n" + err);
              trustOffset = current.length;
              if (/❯\s*Yes, I trust this folder/.test(current)) {
                trustState = "accepted";
                child.stdin.write("\r");
              } else if (/❯\s*No, exit/.test(current)) {
                trustState = "moved";
                child.stdin.write("\x1b[B");
              } else {
                stop("Unrecognized workspace trust dialog; no trust decision was made.");
              }
            }, 500));
          } else if (trustState === "moved") {
            const latest = clean.slice(trustOffset);
            if (latest.includes("❯")) {
              trustState = "accepted";
              trustTimers.push(setTimeout(() => {
                if (!done && !stopping) child.stdin.write("\r");
              }, 250));
            }
          }
          return;
        }
        stop(
          "Claude Code is asking for workspace trust in " + (options.cwd ?? "the working directory") +
            ". No trust decision was made automatically.",
        );
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      out += outDecoder.write(chunk);
      inspect();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += errDecoder.write(chunk);
      inspect();
    });
    child.stdin.on("error", () => {});
    child.on("error", (e) => {
      err += String(e);
      finish(1);
    });
    child.on("close", (code) => finish(stopping ? 1 : (code ?? 1)));
    child.on("exit", (code) => {
      // Allow remaining output to drain, but don't wait forever on inherited pipes.
      setTimeout(() => finish(stopping ? 1 : (code ?? 1)), 250).unref();
    });
  });
}
