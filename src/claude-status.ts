import { runClaudeCloudPty, stripAnsi } from "./claude-pty.ts";
import { claudeBin, idleMinutes as IDLE_ATTENTION_MIN, stateDir, repository } from "./config.ts";
import { cliError, retryRead, runCli, transientFailure } from "./cli.ts";
import type { TrackedSession } from "./types.ts";

const GH_BIN = process.env.GH_BIN || "gh";
const CACHE_TTL_MS = 30_000;
const IDLE_FINISHED_MIN = 5;

async function github(args: string[], timeoutMs: number) {
  const res = await runCli(GH_BIN, args, { timeoutMs, readOnly: true });
  if (res.exitCode) throw cliError("GitHub lookup", res, true);
  return res;
}

export interface TeleportSessionItem {
  index: number;
  updated_text: string;
  idle_minutes: number | null;
  origin: "cloud" | "remote_control";
  title: string;
  repo?: string;
}

export interface GitHubPrSignal {
  number: number;
  title: string;
  state: string;
  draft: boolean;
  head: string;
  base: string;
  url: string;
  updated_at: string;
  created_at: string;
}

export interface GitHubCommitSignal {
  branch: string;
  sha: string;
  date: string;
  subject: string;
  claude_session_id: string | null;
  claude_session_url: string | null;
}

export interface GitHubSignalsSnapshot {
  repo: string;
  fetched_at: string;
  prs: GitHubPrSignal[];
  commits: GitHubCommitSignal[];
  error?: string;
}

export interface TeleportSnapshot {
  fetched_at: string;
  sessions: TeleportSessionItem[];
  error?: string;
}

export type DerivedClaudeStatus =
  | "running"
  | "finished"
  | "idle_needs_attention_inferred"
  | "idle_historical"
  | "unknown";

export interface EvaluatedClaudeStatus {
  status: DerivedClaudeStatus;
  inferred: boolean;
  status_source: string;
  waiting_on: string;
  idle_minutes: number | null;
  teleport_updated_text: string | null;
  teleport_title: string | null;
  prs: GitHubPrSignal[];
  commits: GitHubCommitSignal[];
  checked_at: string;
}

export function parseRelativeAgeMinutes(text: string): number | null {
  const s = text.trim().toLowerCase();
  if (!s) return null;
  if (s === "just now" || s === "now" || s === "<1m ago") return 0;
  const m = s.match(/^(\d+)\s*(s|m|h|d|w|mo|y)\s*ago$/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2];
  switch (unit) {
    case "s": return Math.floor(n / 60);
    case "m": return n;
    case "h": return n * 60;
    case "d": return n * 60 * 24;
    case "w": return n * 60 * 24 * 7;
    case "mo": return n * 60 * 24 * 30;
    case "y": return n * 60 * 24 * 365;
    default: return null;
  }
}

export function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function parseTeleportOutput(raw: string): TeleportSessionItem[] {
  const clean = stripAnsi(raw);
  const lines = clean
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  // Reconstruct numbered entries because cursor positioning may split number/age/title across lines.
  const items: TeleportSessionItem[] = [];
  const ageRe = /^(?:just now|<1m ago|\d+\s*(?:s|m|h|d|w|mo|y)\s*ago)$/i;
  const rowRe = /^(?:❯\s*)?(\d+)\.\s*(.*)$/;

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(rowRe);
    if (!m) continue;
    const index = Number(m[1]);
    let rest = m[2].trim();

    // Gather continuation tokens until next numbered row or footer
    let j = i + 1;
    const parts: string[] = [];
    if (rest) parts.push(rest);
    while (j < lines.length) {
      const next = lines[j];
      if (rowRe.test(next) || /^↑\/↓/.test(next) || /^esc to cancel/i.test(next)) break;
      // Stop if we hit decorative border or prompt footer
      if (/^[─━═]+$/.test(next)) break;
      parts.push(next);
      j++;
      if (parts.length >= 4) break;
    }

    const joined = parts.join(" ").replace(/\s+/g, " ").trim();
    const fullMatch = joined.match(
      /^(just now|<1m ago|\d+\s*(?:s|m|h|d|w|mo|y)\s*ago)\s+(?:(Remote Control)\s+)?(.+)$/i,
    );
    if (fullMatch) {
      const updatedText = fullMatch[1].trim();
      const origin: "cloud" | "remote_control" = fullMatch[2] ? "remote_control" : "cloud";
      const title = fullMatch[3].trim();
      if (title && !ageRe.test(title)) {
        items.push({
          index,
          updated_text: updatedText,
          idle_minutes: parseRelativeAgeMinutes(updatedText),
          origin,
          title,
        });
      }
      i = j - 1;
    }
  }

  // Deduplicate by index keeping last rendered frame
  const byIndex = new Map<number, TeleportSessionItem>();
  for (const item of items) {
    byIndex.set(item.index, item);
  }
  return Array.from(byIndex.values()).sort((a, b) => a.index - b.index);
}

export class ClaudeStatusMonitor {
  private teleportCache: { at: number; data: TeleportSnapshot } | null = null;
  private teleportInFlight: Promise<TeleportSnapshot> | null = null;

  private ghCache = new Map<string, { at: number; data: GitHubSignalsSnapshot }>();
  private ghInFlight = new Map<string, Promise<GitHubSignalsSnapshot>>();
  private commitCache = new Map<string, GitHubCommitSignal>();

  async probeTeleport(force = false): Promise<TeleportSnapshot> {
    if (!force && this.teleportCache && Date.now() - this.teleportCache.at < CACHE_TTL_MS) {
      return this.teleportCache.data;
    }
    if (this.teleportInFlight) return this.teleportInFlight;

    this.teleportInFlight = (async () => {
      const fetchedAt = new Date().toISOString();
      const probe = await retryRead(() => runClaudeCloudPty(claudeBin,
        ["--teleport", "--strict-mcp-config"], { cwd: stateDir, timeoutMs: 12000, picker: true }),
        r => !parseTeleportOutput(r.stdout).length && transientFailure(r));
      const sessions = parseTeleportOutput(probe.stdout);
      const snap: TeleportSnapshot = {
        fetched_at: fetchedAt, sessions,
        error: sessions.length || /No sessions found/i.test(probe.stdout) ? undefined :
          "Unable to read the Claude picker. Check CLI authentication and workspace trust.",
      };
      this.teleportCache = { at: Date.now(), data: snap };
      return snap;
    })().finally(() => {
      this.teleportInFlight = null;
    });

    return this.teleportInFlight;
  }

  async probeGitHub(repo: string, force = false): Promise<GitHubSignalsSnapshot> {
    repo = repository(repo);
    const cached = this.ghCache.get(repo);
    if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.data;
    }
    const existing = this.ghInFlight.get(repo);
    if (existing) return existing;

    const task = (async (): Promise<GitHubSignalsSnapshot> => {
      const fetchedAt = new Date().toISOString();
      try {
        const [prsRes, refsRes] = await Promise.all([
          github([
            "api",
            "repos/" + repo + "/pulls?state=all&sort=updated&direction=desc&per_page=25",
          ], 20_000),
          github([
            "api",
            "repos/" + repo + "/git/matching-refs/heads/claude/",
          ], 20_000).catch(() => ({ stdout: "[]", stderr: "" })),
        ]);

        const rawPrs = JSON.parse(prsRes.stdout) as Array<{
          number: number;
          title: string;
          state: string;
          draft: boolean;
          head: { ref: string; sha: string };
          base: { ref: string };
          html_url: string;
          updated_at: string;
          created_at: string;
        }>;

        const prs: GitHubPrSignal[] = rawPrs.map((p) => ({
          number: p.number,
          title: p.title,
          state: p.state,
          draft: Boolean(p.draft),
          head: p.head.ref,
          base: p.base.ref,
          url: p.html_url,
          updated_at: p.updated_at,
          created_at: p.created_at,
        }));

        const rawRefs = JSON.parse(refsRes.stdout || "[]") as Array<{
          ref: string;
          object: { sha: string };
        }>;

        // Collect unique (branch, sha) from claude/* refs and recent open PRs
        const branchShas = new Map<string, string>();
        for (const r of rawRefs) {
          const b = r.ref.replace(/^refs\/heads\//, "");
          if (r.object?.sha) branchShas.set(b, r.object.sha);
        }
        for (const p of rawPrs.slice(0, 10)) {
          if (p.state === "open" && p.head?.ref && p.head?.sha) {
            branchShas.set(p.head.ref, p.head.sha);
          }
        }

        const commits: GitHubCommitSignal[] = [];
        const entries = Array.from(branchShas.entries()).slice(0, 36);
        for (let i = 0; i < entries.length; i += 6) {
          const chunk = entries.slice(i, i + 6);
          const fetched = await Promise.all(
            chunk.map(async ([branch, sha]) => {
              const cacheKey = repo + ":" + sha;
              const hit = this.commitCache.get(cacheKey);
              if (hit) return { ...hit, branch };
              try {
                const cRes = await github([
                  "api",
                  "repos/" + repo + "/commits/" + sha,
                ], 15_000);
                const c = JSON.parse(cRes.stdout) as {
                  sha: string;
                  commit?: { committer?: { date?: string }; message?: string };
                };
                const msg = c.commit?.message ?? "";
                const m = msg.match(/Claude-Session:\s*(https:\/\/claude\.ai\/code\/((?:session|cse)_[A-Za-z0-9_-]{8,}))/);
                const sig: GitHubCommitSignal = {
                  branch,
                  sha: c.sha.slice(0, 9),
                  date: c.commit?.committer?.date ?? "",
                  subject: msg.split("\n")[0] ?? "",
                  claude_session_id: m ? m[2] : null,
                  claude_session_url: m ? m[1] : null,
                };
                this.commitCache.set(cacheKey, sig);
                return sig;
              } catch {
                return null;
              }
            }),
          );
          for (const item of fetched) {
            if (item) commits.push(item);
          }
        }

        commits.sort((a, b) => b.date.localeCompare(a.date));
        const snap: GitHubSignalsSnapshot = { repo, fetched_at: fetchedAt, prs, commits };
        this.ghCache.set(repo, { at: Date.now(), data: snap });
        return snap;
      } catch (err) {
        const msg = "GitHub correlation unavailable. Check gh authentication and repository access.";
        return { repo, fetched_at: fetchedAt, prs: [], commits: [], error: msg };
      }
    })().finally(() => {
      this.ghInFlight.delete(repo);
    });

    this.ghInFlight.set(repo, task);
    return task;
  }

  matchTeleportItem(session: TrackedSession, teleport: TeleportSnapshot): TeleportSessionItem | null {
    if (!session.title) return null;
    const target = normalizeTitle(session.title);
    if (!target) return null;
    const exact = teleport.sessions.find((t) => normalizeTitle(t.title) === target);
    if (exact) return exact;
    return (
      teleport.sessions.find((t) => {
        const nt = normalizeTitle(t.title);
        return nt.length >= 12 && (nt.includes(target) || target.includes(nt));
      }) ?? null
    );
  }

  evaluateSession(
    session: TrackedSession,
    teleport: TeleportSnapshot,
    gh: GitHubSignalsSnapshot,
  ): EvaluatedClaudeStatus {
    const checkedAt = new Date().toISOString();
    const tp = this.matchTeleportItem(session, teleport);
    const createdMs = Date.parse(session.created_at) || 0;
    const skewGraceMs = 2 * 60_000;

    // 1. Match commits by Claude-Session trailer OR branch activity after creation
    const matchedCommits = gh.commits.filter((c) => {
      if (c.claude_session_id && c.claude_session_id === session.id) return true;
      if (session.branch && c.branch === session.branch) {
        const cMs = Date.parse(c.date) || 0;
        return createdMs > 0 && cMs >= createdMs - skewGraceMs;
      }
      return false;
    });

    const commitBranches = new Set(matchedCommits.map((c) => c.branch));

    // 2. Match PRs by matched commit branch OR tracked branch updated after creation
    const matchedPrs = gh.prs.filter((p) => {
      if (commitBranches.has(p.head)) return true;
      if (session.branch && p.head === session.branch) {
        const uMs = Date.parse(p.updated_at) || 0;
        return createdMs > 0 && uMs >= createdMs - skewGraceMs;
      }
      return false;
    });

    const idleMin = tp?.idle_minutes ?? null;
    const ageMin = createdMs > 0 ? Math.floor((Date.now() - createdMs) / 60_000) : null;
    const hasOutput = matchedCommits.length > 0 || matchedPrs.length > 0;

    if (!tp && !hasOutput && teleport.error && gh.error) {
      return {
        status: "unknown", inferred: true, status_source: "local_state_only",
        waiting_on: "Both activity probes failed. Open the session URL to check status.",
        idle_minutes: null, teleport_updated_text: null, teleport_title: null,
        prs: [], commits: [], checked_at: checkedAt,
      };
    }

    // Determine status
    if (hasOutput && (idleMin === null || idleMin >= IDLE_FINISHED_MIN)) {
      const prDesc = matchedPrs
        .map((p) => "#" + p.number + " (" + (p.draft ? "draft " : "") + p.state + ", " + p.head + " -> " + p.base + ")")
        .join(", ");
      const commitDesc = matchedCommits
        .slice(0, 3)
        .map((c) => c.sha + " on " + c.branch)
        .join(", ");
      const parts: string[] = [];
      if (prDesc) parts.push("PRs: " + prDesc);
      if (commitDesc) parts.push("Commits: " + commitDesc);
      if (tp) parts.push("last activity " + tp.updated_text);
      return {
        status: "finished",
        inferred: true,
        status_source: tp ? "claude_teleport_cli+github_api" : "github_api",
        waiting_on: "Completed work pushed to GitHub (" + parts.join("; ") + "). Ready for review.",
        idle_minutes: idleMin,
        teleport_updated_text: tp?.updated_text ?? null,
        teleport_title: tp?.title ?? null,
        prs: matchedPrs,
        commits: matchedCommits,
        checked_at: checkedAt,
      };
    }

    if (idleMin !== null && idleMin < IDLE_FINISHED_MIN) {
      return {
        status: "running",
        inferred: true,
        status_source: "claude_teleport_cli",
        waiting_on: "Active in Claude Cloud (updated " + tp!.updated_text + ").",
        idle_minutes: idleMin,
        teleport_updated_text: tp!.updated_text,
        teleport_title: tp!.title,
        prs: matchedPrs,
        commits: matchedCommits,
        checked_at: checkedAt,
      };
    }

    if (idleMin !== null && idleMin >= 24 * 60 && session.id.startsWith("teleport:")) {
      return {
        status: "idle_historical",
        inferred: true,
        status_source: "claude_teleport_cli",
        waiting_on: "Historical cloud session (last updated " + tp!.updated_text + ").",
        idle_minutes: idleMin,
        teleport_updated_text: tp!.updated_text,
        teleport_title: tp!.title,
        prs: matchedPrs,
        commits: matchedCommits,
        checked_at: checkedAt,
      };
    }

    if (!hasOutput && ((idleMin !== null && idleMin >= IDLE_ATTENTION_MIN) || (idleMin === null && ageMin !== null && ageMin >= IDLE_ATTENTION_MIN + 5))) {
      const idleLabel = tp ? tp.updated_text : ageMin + "m since creation";
      return {
        status: "idle_needs_attention_inferred",
        inferred: true,
        status_source: tp ? "claude_teleport_cli+github_api_inferred" : "age+github_api_inferred",
        waiting_on:
          "[inferred] Idle (" +
          idleLabel +
          ") with no PR or commits pushed — likely stopped, finished without pushing, waiting for permission approval, or asking a question. Official Claude CLI does not expose live approval/question text; open " +
          session.session_url +
          " to inspect.",
        idle_minutes: idleMin ?? ageMin,
        teleport_updated_text: tp?.updated_text ?? null,
        teleport_title: tp?.title ?? null,
        prs: matchedPrs,
        commits: matchedCommits,
        checked_at: checkedAt,
      };
    }

    return {
      status: "running",
      inferred: true,
      status_source: tp ? "claude_teleport_cli" : "local_state_only",
      waiting_on: tp
        ? "Updated " + tp.updated_text + "; waiting for completion or idle threshold (" + IDLE_ATTENTION_MIN + "m)."
        : "Started recently; waiting for GitHub or teleport activity.",
      idle_minutes: idleMin ?? ageMin,
      teleport_updated_text: tp?.updated_text ?? null,
      teleport_title: tp?.title ?? null,
      prs: matchedPrs,
      commits: matchedCommits,
      checked_at: checkedAt,
    };
  }
}
