import { z } from "zod";
import type { Engine, TrackedSession } from "./types.ts";
import { ModelDefaultsStore } from "./models.ts";
import { load, save } from "./storage.ts";

const engine = z.enum(["claude", "codex", "grok", "opencode", "pi", "omp"]);
const eventType = z.enum(["question", "approval", "finished", "yielded", "error"]);
const event = z.object({
  engine, session_id: z.string(), event: eventType, summary: z.string(),
  label: z.string().optional(), session_url: z.string(), timestamp: z.string(), dedupe_key: z.string(),
});
export type WebhookEvent = z.infer<typeof event>;
const session = z.looseObject({
  engine, id: z.string(), repo: z.string(), session_url: z.string(),
  created_at: z.string(), updated_at: z.string(), last_seen_status: z.string(),
  title: z.string().optional(), label: z.string().optional(),
});
const schema = z.object({
  version: z.literal(1),
  sessions: z.record(z.string(), session),
  last_poll_at: z.string().optional(),
  delivered: z.record(z.string(), z.string()).default({}),
  pending: z.record(z.string(), z.object({
    event, attempts: z.number().int().nonnegative(), next: z.number(),
  })).default({}),
  starts: z.record(z.string(), z.object({
    engine, session_id: z.string(), created_at: z.string(),
  })).default({}),
});
type State = z.infer<typeof schema>;

export class StateStore {
  private readonly file: string;
  private state: State;
  readonly modelDefaults: ModelDefaultsStore;

  constructor(file: string) {
    this.file = file;
    this.modelDefaults = new ModelDefaultsStore(file);
    this.state = load(file, data => schema.parse(data), schema.parse({ version: 1, sessions: {} }));
  }

  private persist() { save(this.file, this.state); }

  listSessions(engine?: Engine): TrackedSession[] {
    return Object.values(this.state.sessions).filter(s => !engine || s.engine === engine)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  getSession(id: string): TrackedSession | undefined {
    return Object.hasOwn(this.state.sessions, id) ? this.state.sessions[id] : undefined;
  }

  upsertSession(session: TrackedSession): TrackedSession {
    const existing = this.getSession(session.id);
    const merged = { ...existing, ...session, created_at: existing?.created_at ?? session.created_at,
      updated_at: new Date().toISOString() };
    this.state.sessions[session.id] = merged;
    this.persist();
    return merged;
  }

  enqueue(id: string, event: WebhookEvent) {
    if (this.state.delivered[id] || this.state.pending[id]) return false;
    this.state.pending[id] = { event, attempts: 0, next: Date.now() };
    this.persist();
    return true;
  }

  pending() { return Object.entries(this.state.pending).sort((a, b) => a[1].next - b[1].next); }

  settle(id: string, retryAt?: number) {
    const entry = this.state.pending[id];
    if (retryAt !== undefined) {
      entry.attempts++;
      entry.next = retryAt;
    } else {
      const { event } = entry;
      const tracked = this.getSession(event.session_id);
      if (tracked) {
        tracked.last_event_sent = event.event;
        tracked.last_event_key = event.dedupe_key;
      }
      this.state.delivered[id] = event.dedupe_key;
      delete this.state.pending[id];
    }
    this.persist();
  }

  setLastPollAt(iso: string) {
    this.state.last_poll_at = iso;
    this.persist();
  }

  getLastPollAt() { return this.state.last_poll_at; }

  getStart(key: string) {
    return Object.hasOwn(this.state.starts, key) ? this.state.starts[key] : undefined;
  }

  rememberStart(key: string, engine: Engine, sessionId: string) {
    this.state.starts[key] = { engine, session_id: sessionId, created_at: new Date().toISOString() };
    this.persist();
  }
}
