import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cliError, runCli } from "./cli.ts";
import { allowedPath, checkoutDirs, stateDir } from "./config.ts";
import { ConnectorError } from "./errors.ts";

export interface LocalWorkspace {
  dir: string;
  branch: string | null;
  source: "clone" | "worktree";
}

function workspaceRoot(): string {
  return path.join(stateDir, "workspaces");
}

async function git(args: string[], cwd?: string) {
  const result = await runCli("git", args, { cwd, timeoutMs: 120_000 });
  if (result.exitCode) throw cliError("git " + args[0], result);
  return result;
}

export async function prepareWorkspace(input: {
  engine: string;
  repo: string;
  branch?: string;
  base_sha?: string;
  working_dir?: string;
}): Promise<LocalWorkspace> {
  const id = randomUUID();
  const dest = path.join(workspaceRoot(), input.engine, id);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const branch = "connector/" + input.engine + "/" + id.slice(0, 8);

  if (input.working_dir) {
    const checkout = allowedPath(input.working_dir, checkoutDirs);
    if (!fs.existsSync(path.join(checkout, ".git"))) {
      throw new ConnectorError("INVALID_CHECKOUT", "Expected a Git checkout.");
    }
    const start = input.base_sha || input.branch || "HEAD";
    await git(["-C", checkout, "worktree", "add", "-b", branch, dest, start]);
    return { dir: dest, branch, source: "worktree" };
  }

  const remote = "https://github.com/" + input.repo + ".git";
  const cloneArgs = ["clone", "--", remote, dest];
  if (input.branch) cloneArgs.splice(1, 0, "--branch", input.branch);
  await git(cloneArgs);
  if (input.base_sha) await git(["-C", dest, "checkout", "--detach", input.base_sha]);
  await git(["-C", dest, "checkout", "-b", branch]);
  return { dir: dest, branch, source: "clone" };
}

export async function workspaceDiff(dir: string): Promise<string> {
  const result = await runCli("git", ["-C", dir, "diff", "--no-color", "HEAD"], {
    timeoutMs: 30_000, readOnly: true,
  });
  if (result.exitCode) throw cliError("git diff", result, true);
  const untracked = await runCli("git", ["-C", dir, "ls-files", "--others", "--exclude-standard", "-z"], {
    timeoutMs: 15_000, readOnly: true,
  });
  if (untracked.exitCode) throw cliError("git ls-files", untracked, true);
  let diff = result.stdout.slice(0, 60_000);
  for (const file of untracked.stdout.split("\0").filter(Boolean)) {
    if (diff.length >= 60_000) break;
    if (diff && !diff.endsWith("\n")) diff += "\n";
    const added = await runCli("git", ["-C", dir, "diff", "--no-index", "--no-color", "--no-ext-diff", "--", "/dev/null", file], {
      timeoutMs: 15_000,
    });
    if ((added.exitCode === 0 || added.exitCode === 1) && added.stdout) diff += added.stdout;
    else if (added.exitCode !== 0) diff += "Untracked file: " + file + "\n";
  }
  return diff.slice(0, 60_000);
}

export function localSessionUrl(engine: string, sessionId: string, dir?: string): string {
  return "local://" + engine + "/" + sessionId + (dir ? "?dir=" + encodeURIComponent(dir) : "");
}
