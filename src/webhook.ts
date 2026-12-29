import { createHash, createHmac } from "node:crypto";
import { backoff } from "./cli.ts";
import type { StateStore, WebhookEvent } from "./state.ts";

export class WebhookNotifier {
  private readonly store: StateStore;
  private readonly url?: string;
  private readonly secret?: string;
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private stopped = false;

  constructor(store: StateStore, url = process.env.WEBHOOK_URL, secret = process.env.WEBHOOK_SECRET) {
    this.store = store;
    if (url && !["http:", "https:"].includes(new URL(url).protocol)) throw new Error("Invalid WEBHOOK_URL");
    this.url = url;
    this.secret = secret;
    this.schedule();
  }

  getStatus() {
    return { enabled: !!this.url, signed: !!this.secret, pending_count: this.store.pending().length };
  }

  enqueue(event: WebhookEvent) {
    if (!this.url) return false;
    const id = createHash("sha256").update(event.dedupe_key).digest("hex");
    const queued = this.store.enqueue(id, event);
    if (queued) this.schedule();
    return queued;
  }

  private schedule() {
    clearTimeout(this.timer);
    if (!this.url || this.stopped || this.active) return;
    const first = this.store.pending()[0];
    if (!first) return;
    const [id, entry] = first;
    this.timer = setTimeout(() => {
      this.active = this.deliver(id, entry.event, entry.attempts).then(() => {
        this.active = undefined;
        this.schedule();
      }).catch(() => {
        this.stopped = true;
        console.error("Webhook delivery paused after a state write failure.");
      });
    }, Math.max(0, entry.next - Date.now()));
  }

  private async deliver(id: string, event: WebhookEvent, attempts: number) {
    const { dedupe_key, ...payload } = event;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ ...payload, event_id: id, sent_at: timestamp });
    const headers: Record<string, string> = {
      "Content-Type": "application/json", "X-Connector-Timestamp": timestamp,
      "X-Connector-Event-Id": id, "Idempotency-Key": id,
    };
    if (this.secret) headers["X-Connector-Signature"] = "sha256=" +
      createHmac("sha256", this.secret).update(body).digest("hex");
    let delivered = false;
    try {
      const res = await fetch(this.url!, {
        method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(15000),
      });
      delivered = res.ok;
      await res.body?.cancel();
    } catch { /* Network errors leave the event queued. */ }
    this.store.settle(id, delivered ? undefined : Date.now() + backoff(attempts));
    if (!delivered) console.error("Webhook delivery failed. Retry scheduled.");
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.active;
  }
}
