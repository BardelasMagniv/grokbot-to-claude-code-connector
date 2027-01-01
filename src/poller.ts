import { findLocalMeta, getLocalCodex } from "./codex-local.ts";
import type { Engines } from "./engines.ts";
import type { StateStore } from "./state.ts";
import type { WebhookEventType } from "./types.ts";
import type { WebhookNotifier } from "./webhook.ts";



function mapCodexStatusToEvent(status: string): WebhookEventType | null {
  const s = status.toLowerCase();
  if (s === "ready" || s === "completed" || s === "done" || s === "finished") return "finished";
  if (s === "error" || s === "failed" || s === "cancelled") return "error";
  if (s.includes("question") || s.includes("input")) return "question";
  if (s.includes("approval") || s.includes("permission")) return "approval";
  if (s.includes("yield") || s.includes("paused") || s.includes("idle")) return "yielded";
  return null;
}

function mapGrokStatusToEvent(status: string): WebhookEventType | null {
  switch (status) {
    case "finished":
      return "finished";
    case "error":
    case "cancelled":
      return "error";
    default:
      return null;
  }
}

function mapClaudeStatusToEvent(status: string): WebhookEventType | null {
  switch (status) {
    case "finished":
      return "finished";
    case "idle_needs_attention_inferred":
      return "yielded";
    case "stopped":
    case "error":
      return "error";
    case "needs_approval":
      return "approval";
    case "question":
      return "question";
    default:
      return null;
  }
}

export class Poller {
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private stopped = false;
  private readonly store: StateStore;
  private readonly engines: Engines;
  private readonly webhook: WebhookNotifier;

  constructor(store: StateStore, engines: Engines, webhook: WebhookNotifier) {
    this.store = store;
    this.engines = engines;
    this.webhook = webhook;
  }

  start(ms: number) {
    if (!ms) return;
    const tick = () => {
      this.active = this.pollOnce().catch(() => console.error("Polling failed. Check CLI access and state permissions."))
        .finally(() => {
          if (!this.stopped) this.timer = setTimeout(tick, ms).unref();
        });
    };
    this.timer = setTimeout(tick, Math.min(ms, 5000)).unref();
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.active;
  }

  async pollOnce() {
    // Local Codex sessions (codex exec on the connector host).
    for (const tracked of this.store.listSessions("codex")) {
      if (!findLocalMeta(tracked.id)) continue;
      const live = await getLocalCodex(tracked.id, {});
      const next = String(live.status ?? "unknown");
      if (next === tracked.last_seen_status) continue;
      this.store.upsertSession({ ...tracked, last_seen_status: next });
      const event = next === "finished" ? "finished" : next === "error" || next === "stopped" ? "error" : null;
      if (event) this.webhook.enqueue({
        engine: "codex", session_id: tracked.id, event,
        summary: "Codex session " + tracked.id + " is " + next + " (model " + String(live.confirmed_model ?? "?") + ", effort " + String(live.confirmed_effort ?? "?") + ").",
        label: tracked.label, session_url: tracked.session_url, timestamp: new Date().toISOString(),
        dedupe_key: ["codex-local", tracked.id, next, String(Array.isArray(live.turns) ? live.turns.length : 0)].join(":"),
      });
    }
    const remaining = new Set(this.store.listSessions("codex")
      .filter(s => !findLocalMeta(s.id) && !["ready", "completed", "done", "finished", "error", "failed", "cancelled"].includes(s.last_seen_status.toLowerCase()))
      .map(s => s.id));
    const seen = new Set<string>();
    let cursor: string | undefined;
    while (!this.stopped && remaining.size) {
      const page = await this.engines.listCodexCloudTasks({ cursor, limit: 20 });
      if (page.error) {
        console.error(page.error.message);
        break;
      }
      for (const task of page.tasks) {
        if (!remaining.delete(task.id)) continue;
        const tracked = this.store.getSession(task.id)!;
        const event = mapCodexStatusToEvent(task.status);
        if (event) this.webhook.enqueue({
          engine: "codex", session_id: task.id, event,
          summary: "Codex Cloud task " + task.id + " is " + task.status + ".",
          label: tracked.label, session_url: task.url || tracked.session_url, timestamp: new Date().toISOString(),
          dedupe_key: ["codex", task.id, event, task.status, task.updated_at].join(":"),
        });
        if (task.status !== tracked.last_seen_status) this.store.upsertSession({
          ...tracked, title: task.title || tracked.title, last_seen_status: task.status,
        });
      }
      if (!page.cursor || seen.has(page.cursor)) break;
      cursor = page.cursor;
      seen.add(cursor);
    }

    const sessions = this.store.listSessions("claude").filter(s => s.last_seen_status !== "archived");
    if (!this.stopped && sessions.length) {
      const monitor = this.engines.claudeStatus;
      const picker = await monitor.probeTeleport(true);
      for (const session of sessions) {
        if (this.stopped) break;
        const gh = await monitor.probeGitHub(session.repo);
        if (picker.error && gh.error) continue;
        const tracked = this.store.getSession(session.id)!;
        if (tracked.updated_at !== session.updated_at) continue;
        const live = monitor.evaluateSession(tracked, picker, gh);
        const event = mapClaudeStatusToEvent(live.status);
        if (event) {
          const prs = live.prs.map(p => [p.number, p.state, p.draft].join(":")).sort();
          const commits = live.commits.map(c => c.sha).sort();
          this.webhook.enqueue({
            engine: "claude", session_id: tracked.id, event,
            summary: live.waiting_on.slice(0, 500), label: tracked.label,
            session_url: tracked.session_url, timestamp: new Date().toISOString(),
            dedupe_key: ["claude", tracked.id, event, live.status, prs.join(","), commits.join(",")].join(":"),
          });
        }
        if (tracked.last_seen_status !== live.status) this.store.upsertSession({ ...tracked, last_seen_status: live.status });
      }
    }
    const grokSessions = this.store.listSessions("grok")
      .filter(s => !["finished", "error", "cancelled", "archived"].includes(s.last_seen_status.toLowerCase()));
    for (const session of grokSessions) {
      if (this.stopped) break;
      try {
        const live = await this.engines.getSession({ engine: "grok", session_id: session.id });
        const status = String(live.status ?? "unknown");
        const tracked = this.store.getSession(session.id)!;
        const event = mapGrokStatusToEvent(status);
        if (event) this.webhook.enqueue({
          engine: "grok", session_id: session.id, event,
          summary: "Grok Build session " + session.id + " is " + status + ".",
          label: tracked.label, session_url: String(live.session_url ?? tracked.session_url),
          timestamp: new Date().toISOString(),
          dedupe_key: ["grok", session.id, event, status, String(live.run_id ?? "")].join(":"),
        });
        if (tracked.last_seen_status !== status) this.store.upsertSession({ ...tracked, last_seen_status: status });
      } catch {
        console.error("Grok Build polling failed for " + session.id + ". Check CURSOR_API_KEY and API access.");
      }
    }
    for (const engine of ["opencode", "pi", "omp"] as const) {
      const localSessions = this.store.listSessions(engine)
        .filter(s => !["finished", "error", "cancelled", "archived"].includes(s.last_seen_status.toLowerCase()));
      for (const session of localSessions) {
        if (this.stopped) break;
        try {
          const live = await this.engines.getSession({ engine, session_id: session.id });
          const status = String(live.status ?? "unknown");
          const tracked = this.store.getSession(session.id)!;
          const event = mapGrokStatusToEvent(status);
          if (event) this.webhook.enqueue({
            engine, session_id: session.id, event,
            summary: engine + " session " + session.id + " is " + status + ".",
            label: tracked.label, session_url: String(live.session_url ?? tracked.session_url),
            timestamp: new Date().toISOString(),
            dedupe_key: [engine, session.id, event, status].join(":"),
          });
          if (tracked.last_seen_status !== status) this.store.upsertSession({ ...tracked, last_seen_status: status });
        } catch {
          console.error(engine + " polling failed for " + session.id + ". Check the local harness process and workspace.");
        }
      }
    }
    if (!this.stopped && this.store.listSessions().length) this.store.setLastPollAt(new Date().toISOString());
  }
}
