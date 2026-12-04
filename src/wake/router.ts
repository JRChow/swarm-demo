import { type AssistantDef, loadAgents } from "../agents";
import type { Env } from "../env";
import { evDeliveriesWhere } from "../events";
import { metric } from "../metrics";
import { recordWakeAttempt } from "./attempt";
import { GithubPrAdapter } from "./github-pr";
import { SignalAdapter } from "./signal";
import type { WakeAdapter, WakeTarget } from "./types";

/** Registry: agent_id -> adapter, built from config (WAKE_<ID>/PR_<ID>). Add a new adapter kind in fromEnv. */
export class WakeRouter {
  constructor(private adapters: Record<string, WakeAdapter>) {}

  static fromEnv(env: Env, fetchImpl?: typeof fetch, assistants: AssistantDef[] = []): WakeRouter {
    const gh = (pr?: string) => new GithubPrAdapter({ token: env.GITHUB_PAT, repo: env.GITHUB_REPO, pr, fetchImpl });
    const adapters: Record<string, WakeAdapter> = {};
    for (const a of loadAgents(env)) {
      if (a.wake === "github-pr") adapters[a.id] = gh(a.pr);
      else if (a.wake === "signal") adapters[a.id] = new SignalAdapter();
      // "none": no adapter -> wake_skipped metric; agent polls on its own.
    }
    // Invited assistants: signal = pull doorbell (/v1/signal); poll = no adapter (they poll MCP).
    for (const a of assistants) {
      if (adapters[a.id]) continue; // config agents always win
      if (a.wake === "signal") adapters[a.id] = new SignalAdapter();
    }
    return new WakeRouter(adapters);
  }

  adapterFor(agent: string): WakeAdapter | undefined {
    return this.adapters[agent];
  }

  /**
   * Ring one delivery's doorbell and record the attempt. Never throws.
   * Returns false when the row was not claimed (already handled, or another
   * ladder tick won the attempts compare-and-swap).
   *
   * A successful ring sets NOTIFIED ("rang") only. It does not set delivered_at.
   * Webhook adapters must do the same: a 2xx is diagnostic and is not delivery.
   */
  async ring(
    db: D1Database,
    t: WakeTarget,
    now = Date.now(),
    opts?: { expectAttempts?: number; clearRef?: boolean },
  ): Promise<boolean> {
    let expected = opts?.expectAttempts;
    if (expected == null) {
      const cur = await db
        .prepare("SELECT COALESCE(attempts,0) AS attempts, status FROM deliveries WHERE id=?")
        .bind(t.delivery_id)
        .first<{ attempts: number; status: string }>();
      if (!cur || (cur.status !== "PENDING" && cur.status !== "NOTIFIED")) return false;
      expected = cur.attempts;
    }
    const [, claimed] = await db.batch(recordWakeAttempt(db, t.delivery_id, expected, now, !!opts?.clearRef));
    if (claimed.meta.changes !== 1) return false;

    const adapter = this.adapters[t.agent_id];
    if (!adapter) {
      await metric(db, "wake_skipped", { agent_id: t.agent_id, room_id: t.room_id, msg_id: t.msg_id, meta: { reason: "no adapter" } });
      return true;
    }
    try {
      const r = await adapter.wake(t);
      if (r.ok && !r.passive) {
        await db.batch([
          evDeliveriesWhere(db, "id=? AND status IN ('PENDING','NOTIFIED')", [t.delivery_id], now),
          db
            .prepare(
              "UPDATE deliveries SET status='NOTIFIED', notified_at=?, external_ref=COALESCE(?, external_ref) WHERE id=? AND status IN ('PENDING','NOTIFIED')",
            )
            .bind(now, r.external_ref ?? null, t.delivery_id),
        ]);
        await metric(db, "wake_sent", { agent_id: t.agent_id, room_id: t.room_id, msg_id: t.msg_id, meta: { adapter: adapter.name } });
      } else if (r.ok && r.passive) {
        await metric(db, "wake_queued", { agent_id: t.agent_id, room_id: t.room_id, msg_id: t.msg_id, meta: { adapter: adapter.name } });
      } else {
        console.warn(`[wake] ${adapter.name} ${t.agent_id}: ${r.error}`);
        await metric(db, r.skipped ? "wake_skipped" : "wake_error", {
          agent_id: t.agent_id, room_id: t.room_id, msg_id: t.msg_id, meta: { adapter: adapter.name, error: r.error },
        });
      }
    } catch (e) {
      console.warn(`[wake] ${adapter.name} ${t.agent_id} threw: ${(e as Error).message}`);
      await metric(db, "wake_error", { agent_id: t.agent_id, room_id: t.room_id, msg_id: t.msg_id, meta: { adapter: adapter.name, error: (e as Error).message } });
    }
    return true;
  }

  async cleanup(db: D1Database, agent: string, externalRef: string | null): Promise<void> {
    if (!externalRef) return;
    const adapter = this.adapters[agent];
    if (!adapter?.cleanup) return;
    try {
      await adapter.cleanup(externalRef);
      await metric(db, "wake_cleanup", { agent_id: agent, meta: { adapter: adapter.name } });
    } catch (e) {
      await metric(db, "wake_cleanup_error", { agent_id: agent, meta: { error: (e as Error).message } });
    }
  }
}
