/** Retry ladder: 15s, 60s, 5m, 30m, then EXPIRED. The Live alarm runs it; this cron is the backstop. */
import type { Env } from "./env";
import { evDeliveriesWhere } from "./events";
import { metric } from "./metrics";
import { DM_WAKE_SQL, nextLadder } from "./receipts";
import { windowFor } from "./status";
import type { WakeRouter } from "./wake/router";
import { activeMs, afterActive, inWindow, type WakeWindow } from "./window";

interface DueDelivery {
  id: number;
  msg_id: string;
  seq: number;
  room_id: string;
  agent_id: string;
  attempts: number;
  last_attempt_at: number | null;
  external_ref: string | null;
  status: string;
  created_at: number;
}

const WAKE_WORTHY = `
  d.status IN ('PENDING','NOTIFIED')
  AND d.delivered_at IS NULL AND d.read_at IS NULL AND d.replied_at IS NULL
  AND (
    m.expect_reply = 1 OR m.kind = 'task_open' OR ${DM_WAKE_SQL}
    OR d.agent_id = (
      SELECT p.sender_id FROM messages p
      WHERE p.msg_id = m.in_reply_to AND p.sender_type = 'agent'
        AND (p.expect_reply = 1 OR p.kind = 'task_open')
    )
  )`;

export async function runRetryLadder(
  env: Env,
  router: WakeRouter,
  now = Date.now(),
): Promise<{ retried: number; expired: number; nextAt: number | null }> {
  const db = env.DB;
  const due = await db
    .prepare(
      `SELECT d.id, d.msg_id, d.seq, d.room_id, d.agent_id, COALESCE(d.attempts,0) AS attempts,
              d.last_attempt_at, d.external_ref, d.status, m.created_at
       FROM deliveries d JOIN messages m ON m.msg_id = d.msg_id
       WHERE ${WAKE_WORTHY}
       ORDER BY COALESCE(d.last_attempt_at, m.created_at) ASC
       LIMIT 200`,
    )
    .all<DueDelivery>();

  let retried = 0;
  let expired = 0;
  let nextAt: number | null = null;
  const consider = (at: number) => {
    if (nextAt == null || at < nextAt) nextAt = at;
  };

  for (const d of due.results) {
    const anchor = d.last_attempt_at ?? d.created_at;
    const w = windowFor(env, d.agent_id);
    // Gaps count only while the recipient's window is open, so a DM posted
    // overnight does not burn the ladder and expire before morning.
    if (w && !inWindow(w, now)) {
      await metric(db, "wake_skipped", { agent_id: d.agent_id, room_id: d.room_id, msg_id: d.msg_id, meta: { reason: "outside_window" } });
      consider(nextOpen(w, now));
      continue;
    }
    const elapsed = w ? activeMs(w, anchor, now) : now - anchor;
    const step = nextLadder(d.attempts, 0, elapsed);
    if (step.action === "wait") {
      consider(dueAt(w, now, Math.max(0, step.at - elapsed)));
      continue;
    }
    if (step.action === "expire") {
      const [, upd] = await db.batch([
        evDeliveriesWhere(db, "id=? AND status IN ('PENDING','NOTIFIED') AND COALESCE(attempts,0)=? AND delivered_at IS NULL", [d.id, d.attempts], now),
        db
          .prepare("UPDATE deliveries SET status='EXPIRED' WHERE id=? AND status IN ('PENDING','NOTIFIED') AND COALESCE(attempts,0)=? AND delivered_at IS NULL")
          .bind(d.id, d.attempts),
      ]);
      if (upd.meta.changes !== 1) continue;
      expired++;
      await metric(db, "wake_expired", { agent_id: d.agent_id, room_id: d.room_id, msg_id: d.msg_id });
      await router.cleanup(db, d.agent_id, d.external_ref);
      continue;
    }
    if (d.external_ref) await router.cleanup(db, d.agent_id, d.external_ref);
    const claimed = await router.ring(
      db,
      { agent_id: d.agent_id, room_id: d.room_id, seq: d.seq, msg_id: d.msg_id, delivery_id: d.id },
      now,
      { expectAttempts: d.attempts, clearRef: d.attempts >= 1 || !!d.external_ref },
    );
    if (!claimed) continue;
    retried++;
    await metric(db, "wake_retry", { agent_id: d.agent_id, room_id: d.room_id, msg_id: d.msg_id });
    const again = nextLadder(d.attempts + 1, 0, 0);
    if (again.action === "wait") consider(dueAt(w, now, again.at));
  }
  if (due.results.length === 200) consider(now + 15_000);
  return { retried, expired, nextAt };
}

/** Wall time when `need` more milliseconds of in-window time have elapsed. */
function dueAt(w: WakeWindow | null, now: number, need: number): number {
  if (!w || w.all_day) return now + need;
  return afterActive(w, now, need) ?? now + need;
}

/** Next moment the window is open, at least a minute out so a closed window does not spin the alarm. */
function nextOpen(w: WakeWindow, now: number): number {
  let t = now + 60_000;
  const limit = now + 26 * 3600_000;
  while (t < limit) {
    if (inWindow(w, t)) return t;
    t += 15 * 60_000;
  }
  return now + 3600_000;
}

/** Cron backstop. Same ladder as the Live alarm; the return shape stays {retried, expired}. */
export async function retrySweep(env: Env, router: WakeRouter, now = Date.now()): Promise<{ retried: number; expired: number }> {
  const r = await runRetryLadder(env, router, now);
  return { retried: r.retried, expired: r.expired };
}
