/**
 * Wake retry ladder and the DM check. Receipt labels live next to messageView
 * (deliveryView in mesh.ts) so the status CHECK stays the source of the column.
 */

/** Gaps after the initial ring: 15s, 60s, 5m, then 30m and EXPIRED. */
export const RETRY_LADDER_MS = [15_000, 60_000, 5 * 60_000, 30 * 60_000] as const;

export type LadderAction = "wait" | "ring" | "expire";

/**
 * `attempts` is how many wake attempts are already recorded. The ring at post
 * time counts as 1, so the first retry is 15s later. attempts 0 (the ring never
 * recorded) waits out the first gap from `anchorMs` before a catch-up ring.
 * After the fourth recorded attempt, the last gap elapsing marks EXPIRED.
 */
export function nextLadder(attempts: number, anchorMs: number, now: number): { action: LadderAction; at: number } {
  const n = Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 0;
  if (n >= RETRY_LADDER_MS.length) {
    const at = anchorMs + RETRY_LADDER_MS[RETRY_LADDER_MS.length - 1];
    return now >= at ? { action: "expire", at } : { action: "wait", at };
  }
  const at = anchorMs + RETRY_LADDER_MS[n === 0 ? 0 : n - 1];
  if (now < at) return { action: "wait", at };
  return { action: "ring", at };
}

/** A 2-member subset room (`set:a+b`). Named rooms and larger sets stay channels. */
export function isDirectRoom(roomId: string, memberCount: number): boolean {
  return roomId.startsWith("set:") && memberCount === 2;
}

/**
 * Owner-facing receipt. `status` stays inside its CHECK. NOTIFIED is "rang"
 * and still displays as sent. EXPIRED displays as expired unless a later
 * receipt column already moved the row forward.
 */
export type Receipt = "sent" | "delivered" | "read" | "replied" | "expired";

export function receiptOf(d: {
  status: string;
  delivered_at?: number | null;
  read_at?: number | null;
  replied_at?: number | null;
}): Receipt {
  if (d.replied_at != null) return "replied";
  if (d.status === "READ" || d.status === "ACKED" || d.read_at != null) return "read";
  if (d.delivered_at != null) return "delivered";
  if (d.status === "EXPIRED") return "expired";
  return "sent";
}

const RECEIPT_RANK: Record<Receipt, number> = { expired: 0, sent: 1, delivered: 2, read: 3, replied: 4 };

/** Least-complete recipient. That one tick is what the dashboard shows until you tap. */
export function aggregateReceipt(receipts: Receipt[]): Receipt {
  let best: Receipt = "sent";
  let rank = 99;
  for (const r of receipts) {
    const n = RECEIPT_RANK[r] ?? 1;
    if (n < rank) {
      rank = n;
      best = r;
    }
  }
  return best;
}

/** Non-terminal post in a 2-member `set:` room. `m` is the messages alias. */
export const DM_WAKE_SQL =
  "(m.kind NOT IN ('done','conflict') AND m.room_id LIKE 'set:%' AND (LENGTH(m.room_id) - LENGTH(REPLACE(m.room_id, '+', ''))) = 1)";
